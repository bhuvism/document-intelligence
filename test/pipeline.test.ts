import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { UsageLog } from '../src/usage/usage';
import { AnalyzeController } from '../src/analyze/analyze.controller';
import type { ClairicExtractor, ExtractionSource } from '../src/cloudflare/clairic';
import type { Advisor } from '../src/cloudflare/advisor';
import type { BodyMapper } from '../src/cloudflare/body-mapper';
import type { RangePicker } from '../src/cloudflare/range-picker';
import { parsePage, type PageReader } from '../src/cloudflare/reader';
import type { ClefClassifier, PageClassification } from '../src/cloudflare/clef';
import { loadConfig } from '../src/config/config';
import { parseDocTypes } from '../src/doc-types/doc-types';
import { detectKind, renderPages, slicePdf, unreadableReason } from '../src/pdf/pdf';
import { tableProblems } from '../src/pipeline/checks';
import { DocumentPipeline } from '../src/pipeline/document.pipeline';
import { score } from '../src/pipeline/scoring';
import { segmentPages, type ClassifiedPage } from '../src/pipeline/segment';
import { msUntilNextUtcDay } from '../src/queue/queue.consumer';
import type { ObjectStore } from '../src/storage/object-store';
import { parseObjectPath } from '../src/storage/object-path';

const noRanges = { pick: async () => assert.fail('no range needs the model here') } as unknown as RangePicker;
const noBody = { map: async () => assert.fail('nothing to place here') } as unknown as BodyMapper;
const noAdvice = { documents: async () => assert.fail('too little text to explain') } as unknown as Advisor;
const opts = { minConfidence: 0.75, newDocumentThreshold: 0.5 };
const page = (number: number, type: string, confidence = 0.95, startsDocument = 0.1): ClassifiedPage => ({
  number, type, confidence, startsDocument, inputTokens: 100,
});
const shape = (pages: ClassifiedPage[]) => segmentPages(pages, opts).map((s) => `${s.type}:${s.pages.join('-')}`);

async function blankPdf(pages: number): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([595, 842]);
  return Buffer.from(await doc.save());
}

const sample = () => JSON.parse(readFileSync('mongo/document-types.sample.json', 'utf8'));

test('rejects a missing, inactive or incomplete document type config', () => {
  assert.throws(() => parseDocTypes(null), /No application_configurations/);
  assert.throws(() => parseDocTypes({ ...sample(), isactive: false }), /isactive=false/);
  const noOther = sample();
  delete noOther.configuration.types.other;
  assert.throws(() => parseDocTypes(noOther), /must define "other"/);
});

test('groups a mixed bundle', () => {
  assert.deepEqual(
    shape([page(1, 'approval_letter', 0.9, 0.9), page(2, 'approval_letter'), page(3, 'discharge_summary', 0.9, 0.9), page(4, 'discharge_summary')]),
    ['approval_letter:1-2', 'discharge_summary:3-4'],
  );
});

test('keeps two documents of one type apart when a first page is seen', () => {
  assert.deepEqual(shape([page(1, 'approval_letter', 0.9, 0.9), page(2, 'approval_letter', 0.9, 0.9)]), [
    'approval_letter:1-1', 'approval_letter:2-2',
  ]);
});

test('an unsure page continues the previous document and is flagged', () => {
  const [only, ...rest] = segmentPages([page(1, 'discharge_summary', 0.9, 0.9), page(2, 'other', 0.3)], opts);
  assert.equal(rest.length, 0);
  assert.deepEqual(only!.pages, [1, 2]);
  assert.equal(only!.needsReview, true);
});

test('blank pages do not split a document', () => {
  assert.deepEqual(shape([page(1, 'kyc', 0.9, 0.9), page(2, 'blank_page'), page(3, 'kyc')]), ['kyc:1-3']);
});

test('reads R2 and S3 paths', () => {
  assert.deepEqual(parseObjectPath('r2://b/a/c.pdf'), { store: 'r2', bucket: 'b', key: 'a/c.pdf' });
  assert.deepEqual(parseObjectPath('a/c.pdf', 'def'), { store: 'r2', bucket: 'def', key: 'a/c.pdf' });
  assert.deepEqual(parseObjectPath('https://acc.r2.cloudflarestorage.com/b/x%20y.pdf'), { store: 'r2', bucket: 'b', key: 'x y.pdf' });
  assert.throws(() => parseObjectPath('https://example.com/b/x.pdf'));
  assert.throws(() => parseObjectPath('a/c.pdf'));
});

test('renders and slices a real PDF', async () => {
  const pdf = await blankPdf(3);
  assert.equal(detectKind(pdf), 'pdf');
  const pages = await renderPages(pdf, 1.2, 10);
  assert.equal(pages.length, 3);
  assert.equal(detectKind(pages[0]!.data), 'image/png');
  assert.equal((await PDFDocument.load(await slicePdf(pdf, 2, 3))).getPageCount(), 2);
  await assert.rejects(renderPages(pdf, 1.2, 2), /MAX_PAGES/);
});

test('pipeline classifies, segments and extracts each document with its own fields', async () => {
  const answers: PageClassification[] = [
    { type: 'approval_letter', confidence: 0.97, startsDocument: 0.9, inputTokens: 1000 },
    { type: 'discharge_summary', confidence: 0.92, startsDocument: 0.9, inputTokens: 1000 },
    { type: 'discharge_summary', confidence: 0.9, startsDocument: 0.1, inputTokens: 1000 },
  ];
  let next = 0;
  const asked: string[][] = [];
  const classifier = { classifyPage: async () => answers[next++]! } as unknown as ClefClassifier;
  const extractor = {
    extract: async (source: ExtractionSource, fields: Record<string, unknown>) => {
      assert.ok('pdf' in source);
      asked.push(Object.keys(fields));
      return { fields: {}, truncated: false, inputTokens: 500, passes: 2 };
    },
  } as unknown as ClairicExtractor;
  const config = loadConfig({ CLOUDFLARE_ACCOUNT_ID: 'test', CLOUDFLARE_API_TOKEN: 'test', MONGO_URI: 'mongodb://unused' });
  const reader = {
    read: async () => ({ content: { title: 'Printed title', details: [{ label: 'Lab No', value: '7' }], tables: [], notes: [] }, neurons: 10 }),
  } as unknown as PageReader;
  const pipeline = new DocumentPipeline(classifier, extractor, config, parseDocTypes(sample()), reader, noRanges, noBody, noAdvice);

  const result = await pipeline.process(await blankPdf(3));

  assert.deepEqual(result.segments.map((s) => s.pages), [[1, 1], [2, 3]]);
  assert.ok(asked[0]!.includes('approved_amount'));
  assert.ok(asked[1]!.includes('discharge_date'));
  assert.equal(result.usage.classifyTokens, 3000);
  assert.equal(result.usage.extractPasses, 4);
});

test('scores against hand-marked boundaries', () => {
  const actual = segmentPages([page(1, 'kyc', 0.9, 0.9), page(2, 'other', 0.9, 0.9)], opts);
  assert.deepEqual(score([{ pages: [1, 2], type: 'kyc' }], actual), {
    pagesCorrect: 1, pagesTotal: 2, segmentsExact: 0, segmentsTotal: 1,
  });
});

test('quota pause ends at the next UTC midnight', () => {
  assert.equal(msUntilNextUtcDay(new Date('2026-12-22T23:00:00Z')), 3_600_000);
});

test('renders every page once, in order, across reopened batches', async () => {
  const doc = await PDFDocument.create();
  for (let i = 1; i <= 12; i++) doc.addPage([100 + i, 100]);
  const file = Buffer.from(await doc.save());
  const pages = await renderPages(file, 1, 12);
  assert.deepEqual(pages.map((p) => p.number), Array.from({ length: 12 }, (_, i) => i + 1));
  // PNG width is at byte 16: each page has its own, so a mix-up would show.
  assert.deepEqual(pages.map((p) => p.data.readUInt32BE(16)), Array.from({ length: 12 }, (_, i) => 101 + i));
  await assert.rejects(renderPages(file, 1, 11), /MAX_PAGES/);
});

test('unreadable files are told apart from errors worth retrying', async () => {
  assert.equal(unreadableReason(new Error('PDF has 90 pages; MAX_PAGES is 60')), 'too_many_pages');
  assert.equal(unreadableReason(new Error('fetch failed')), null);
  const broken = await renderPages(Buffer.from('%PDF-1.4 not really a pdf'), 1, 10).catch((err: Error) => err);
  assert.equal(unreadableReason(broken), 'unreadable');
});

test('a few files run at once, the rest wait, and a failure frees its place', async () => {
  let running = 0;
  let most = 0;
  const classifier = {
    classifyPage: async () => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 20));
      running--;
      return { type: 'other', confidence: 1, startsDocument: 1, inputTokens: 1 };
    },
  } as unknown as ClefClassifier;
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]);
  for (const [atOnce, expected] of [['1', 1], ['3', 3]] as const) {
    most = 0;
    const config = loadConfig({ CLOUDFLARE_ACCOUNT_ID: 'a', CLOUDFLARE_API_TOKEN: 'b', MONGO_URI: 'mongodb://x', EXTRACT: 'false', FILES_AT_ONCE: atOnce });
    const pipeline = new DocumentPipeline(classifier, {} as ClairicExtractor, config, {}, {} as PageReader, noRanges, noBody, noAdvice);
    let loaded = 0;
    const file = (data: Buffer) => async () => { loaded++; return data; };
    const all = [png, Buffer.from('nope'), png, png, png, png, png].map((f) => pipeline.process(file(f)));
    await Promise.resolve();
    assert.ok(loaded <= expected, 'a waiting file is not loaded yet');
    assert.deepEqual((await Promise.allSettled(all)).map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled', 'fulfilled', 'fulfilled', 'fulfilled', 'fulfilled']);
    assert.equal(most, expected);
  }
});

test('an opened file goes on while other files are still being opened', async () => {
  const pdf = async (pages: number, width: number) => {
    const doc = await PDFDocument.create();
    for (let i = 0; i < pages; i++) doc.addPage([width, 100]);
    return Buffer.from(await doc.save());
  };
  const steps: string[] = [];
  const classifier = {
    classifyPage: async (image: Buffer) => {
      steps.push(`opened ${image.readUInt32BE(16)}`); // a PNG's width, to tell the files apart
      return { type: 'approval_letter', confidence: 1, startsDocument: 0, inputTokens: 1 };
    },
  } as unknown as ClefClassifier;
  const extractor = {
    extract: async () => {
      steps.push('fields');
      return { fields: {}, truncated: false, inputTokens: 1, passes: 1 };
    },
  } as unknown as ClairicExtractor;
  const reader = { read: async () => ({ content: { title: '', details: [], tables: [], notes: [] }, neurons: 0 }) } as unknown as PageReader;
  const config = loadConfig({ CLOUDFLARE_ACCOUNT_ID: 'a', CLOUDFLARE_API_TOKEN: 'b', MONGO_URI: 'mongodb://x', RENDER_SCALE: '1', FILES_AT_ONCE: '3' });
  const pipeline = new DocumentPipeline(classifier, extractor, config, parseDocTypes(sample()), reader, noRanges, noBody, noAdvice);
  const files = await Promise.all([pdf(1, 101), pdf(20, 102), pdf(20, 103)]);

  await Promise.all(files.map((file) => pipeline.process(file)));

  assert.ok(steps.indexOf('fields') < steps.indexOf('opened 103'), 'the first file waited for the last one to open');
});

test('analysing by object id: only listed buckets, and errors get their own codes', async () => {
  const read: string[] = [];
  const store = {
    read: async (path: string) => {
      read.push(path);
      throw Object.assign(new Error('x'), { name: path.endsWith('gone') ? 'NoSuchKey' : 'AccessDenied' });
    },
  } as unknown as ObjectStore;
  const config = loadConfig({
    CLOUDFLARE_ACCOUNT_ID: 'a', CLOUDFLARE_API_TOKEN: 'b', MONGO_URI: 'mongodb://x', ANALYZE_BUCKETS: 'uploads, other',
  });
  const pipeline = new DocumentPipeline({} as ClefClassifier, {} as ClairicExtractor, config, {}, {} as PageReader, noRanges, noBody, noAdvice);
  const controller = new AnalyzeController(pipeline, store, new UsageLog(), config);
  const code = (body: unknown) => controller.object(body, {}).then(() => 'ok', (e: { getResponse(): { error: string } }) => e.getResponse().error);
  assert.equal(await code({ bucket: 'email-attachments', key: 'k' }), 'bucket_not_allowed');
  assert.equal(await code({ bucket: 'uploads' }), 'bad_request');
  assert.deepEqual(read, []);
  assert.equal(await code({ bucket: 'uploads', key: 'gone' }), 'not_found');
  assert.equal(await code({ bucket: 'other', key: 'k' }), 'storage_access_denied');
  assert.deepEqual(read, ['r2://uploads/gone', 'r2://other/k']);
});

test('reads everything by default, but only the named fields where a type says so', async () => {
  const classifier = {
    classifyPage: async () => ({ type: pageTypes.shift()!, confidence: 1, startsDocument: 1, inputTokens: 1 }),
  } as unknown as ClefClassifier;
  const pageTypes = ['other', 'pan_card', 'lab_report'];
  const extractor = { extract: async () => ({ fields: {}, inputTokens: 1, passes: 1, truncated: false }) } as unknown as ClairicExtractor;
  let calls = 0;
  const reader = {
    read: async () => {
      if (++calls === 2) throw new Error('model error');
      return { content: { title: 'T', details: [{ label: 'a', value: 'b' }], tables: [], notes: ['n'] }, neurons: 1 };
    },
  } as unknown as PageReader;
  const config = loadConfig({ CLOUDFLARE_ACCOUNT_ID: 'a', CLOUDFLARE_API_TOKEN: 'b', MONGO_URI: 'mongodb://x' });
  const { segments } = await new DocumentPipeline(classifier, extractor, config, parseDocTypes(sample()), reader, noRanges, noBody, noAdvice).process(await blankPdf(3));
  assert.deepEqual(segments[0]!.content, { details: [{ page: 1, label: 'a', value: 'b' }], tables: [], notes: [{ page: 1, text: 'n' }] });
  assert.equal(segments[1]!.content, undefined);
  assert.equal(calls, 2);
  assert.deepEqual(segments[2]!.reviewReasons, ['page 3: could not be read in full']);
});

test('cleans up model answers and never quotes them in errors', () => {
  const table = { title: '', columns: ['Test', 'Result'], rows: [['Test', 'Result'], ['TSH', ' 3 '], ['', '']] };
  const page = parsePage('```json' + JSON.stringify({ title: 'A\nB', details: [{ label: 'x', value: '' }, { label: 'Lab No:', value: '7' }], tables: [table, { title: 'Empty', columns: ['Product', 'WM-700'], rows: [] }], notes: [''] }) + '```');
  assert.deepEqual(page, { title: 'A · B', details: [{ label: 'x', value: '' }, { label: 'Lab No', value: '7' }], tables: [{ ...table, rows: [['TSH', '3']] }], notes: ['Empty | Product | WM-700'] });
  assert.deepEqual(parsePage({ title: '', details: [], tables: [], notes: ['Male: 13 - 17\\nFemale: 12 - 15'] }).notes, ['Male: 13 - 17\nFemale: 12 - 15']);
  assert.throws(() => parsePage('{"title": "Asha'), (e: Error) => !e.message.includes('Asha'));
});

test('spots result rows that look misread', () => {
  const columns = ['Test', 'Result', 'Unit', 'Reference Range', 'Flag'];
  const problems = (...rows: string[][]) => tableProblems({ title: '', columns, rows });
  assert.deepEqual(problems(['Hb', '10.8', 'g/dL', '12 - 15', 'L'], ['WBC', '7', 'x', '4 - 10', ''], ['HIV', 'Negative', '', '', '']), []);
  assert.deepEqual(problems(['Hb', '18', '', '', '']), ['row 1: no unit or range']);
  assert.deepEqual(problems(['Hb', '18']), ['row 1: cells do not match the columns']);
  assert.deepEqual(tableProblems({ title: '', columns: ['Item', 'Amount'], rows: [['Bed', '100']] }), []);
});

test('each document of a file gets its own explanation, asked for together', async () => {
  const types = ['approval_letter', 'other', 'pan_card', 'discharge_summary'];
  const classifier = { classifyPage: async () => ({ type: types.shift()!, confidence: 1, startsDocument: 1, inputTokens: 1 }) } as unknown as ClefClassifier;
  const extractor = { extract: async () => ({ fields: {}, inputTokens: 1, passes: 1, truncated: false }) } as unknown as ClairicExtractor;
  let page = 0;
  const reader = { read: async () => ({ content: { title: '', details: [], tables: [], notes: [`This is the text of page ${++page}, long enough to be explained.`] }, neurons: 1 }) } as unknown as PageReader;
  let calls = 0;
  const advisor = {
    documents: async (docs: { text: string; type: string | null }[]) => {
      calls++;
      return { neurons: 5, answers: docs.map((d, i) => (i === 2 ? null : { name: 'Notice', insights: { kind: 'document', summary: d.text, dates: [], amounts: [], actions: [] } })) };
    },
  } as unknown as Advisor;
  const config = loadConfig({ CLOUDFLARE_ACCOUNT_ID: 'a', CLOUDFLARE_API_TOKEN: 'b', MONGO_URI: 'mongodb://x' });
  const { segments, usage } = await new DocumentPipeline(classifier, extractor, config, parseDocTypes(sample()), reader, noRanges, noBody, advisor).process(await blankPdf(4));
  assert.equal(calls, 1);
  assert.equal(usage.insightNeurons, 5);
  for (const i of [0, 1]) assert.equal((segments[i]!.insights as { summary: string }).summary, segments[i]!.content!.notes[0]!.text);
  assert.deepEqual(segments.map((s) => s.name), [undefined, 'Notice', undefined, undefined]);
  assert.deepEqual(segments.map((s) => Boolean(s.insights)), [true, true, false, false]); // ID cards are never sent; the last had no answer
});
