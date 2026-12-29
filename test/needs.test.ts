import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import type { Advisor } from '../src/cloudflare/advisor';
import type { BodyMapper } from '../src/cloudflare/body-mapper';
import type { ClairicExtractor } from '../src/cloudflare/clairic';
import type { ClefClassifier } from '../src/cloudflare/clef';
import type { RangePicker } from '../src/cloudflare/range-picker';
import type { PageReader } from '../src/cloudflare/reader';
import { loadConfig } from '../src/config/config';
import { parseDocTypes } from '../src/doc-types/doc-types';
import { DocumentPipeline } from '../src/pipeline/document.pipeline';
import { FULL, parseNeeds, type Needs } from '../src/pipeline/needs';

/** A receipt, a lab report, a resume and a PAN card in one file: which steps ask a model? */
async function steps(needs?: Needs) {
  const types = ['receipt', 'lab_report', 'resume', 'pan_card'];
  const order = [...types];
  const asked = { read: 0, explained: 0, resumes: 0, ranges: 0, body: 0 };
  const classifier = { classifyPage: async () => ({ type: order.shift()!, confidence: 1, startsDocument: 1, inputTokens: 1 }) } as unknown as ClefClassifier;
  const extractor = { extract: async () => ({ fields: {}, inputTokens: 1, passes: 1, truncated: false }) } as unknown as ClairicExtractor;
  const reader = { read: async () => {
    asked.read++;
    return { neurons: 1, content: { title: 'T', details: [{ label: 'Sex', value: 'Female' }], notes: ['Long enough to say something about this made-up page.'],
      tables: [{ title: 'Results', columns: ['Test', 'Result', 'Unit', 'Reference range'], rows: [['Haemoglobin', '13.1', 'g/dL', 'Men: 13.0-17.0; Women: 12.0-15.0']] }] } };
  } } as unknown as PageReader;
  const ranges = { pick: async () => { asked.ranges++; return { limits: [null], neurons: 1 }; } } as unknown as RangePicker;
  const body = { map: async () => { asked.body++; return { places: new Map(), neurons: 1 }; } } as unknown as BodyMapper;
  const advisor = {
    documents: async (docs: unknown[]) => { asked.explained += docs.length; return { answers: docs.map(() => null), neurons: 1 }; },
    resume: async () => { asked.resumes++; return { insights: { kind: 'resume' }, neurons: 1 }; },
  } as unknown as Advisor;
  const doc = await PDFDocument.create();
  for (const _ of types) doc.addPage([200, 200]);
  const config = loadConfig({ CLOUDFLARE_ACCOUNT_ID: 'a', CLOUDFLARE_API_TOKEN: 'b', MONGO_URI: 'mongodb://x' });
  const pipeline = new DocumentPipeline(classifier, extractor, config, parseDocTypes(JSON.parse(readFileSync('mongo/document-types.sample.json', 'utf8'))), reader, ranges, body, advisor);
  const { segments } = await pipeline.process(Buffer.from(await doc.save()), needs);
  assert.deepEqual(segments.map((s) => s.type), types, 'sorting is never left out');
  assert.ok(segments.every((s) => s.fields), 'nor are the named fields');
  return asked;
}

test('a caller that asks for nothing special gets everything, as before', async () => {
  const all = await steps();
  assert.deepEqual([all.read, all.explained, all.resumes, all.body], [3, 2, 1, 1]);
  assert.ok(all.ranges > 0);
  assert.deepEqual(await steps(FULL), all);
});

test('"special" keeps the ordinary document away from the slow model, but not lab reports and resumes', async () => {
  const s = await steps({ explain: 'special', extract: 'everything' });
  assert.deepEqual([s.read, s.explained, s.resumes, s.body], [3, 1, 1, 1]);
});

test('"none" never asks the slow model', async () => {
  const s = await steps({ explain: 'none', extract: 'everything' });
  assert.deepEqual(s, { read: 3, explained: 0, resumes: 0, ranges: 0, body: 0 });
});

test('"fields" reads in full only what is to be explained', async () => {
  assert.equal((await steps({ explain: 'special', extract: 'fields' })).read, 2);
  assert.deepEqual(await steps({ explain: 'none', extract: 'fields' }), { read: 0, explained: 0, resumes: 0, ranges: 0, body: 0 });
});

test('a request overrides what its app usually needs, and a wrong word is refused', () => {
  const from = (given: Partial<Record<keyof Needs, string>>) => (name: keyof Needs) => given[name];
  const usual = parseNeeds(from({ explain: 'special', extract: 'fields' }))!;
  assert.deepEqual(parseNeeds(from({}), usual), usual);
  assert.deepEqual(parseNeeds(from({ explain: 'all' }), usual), { explain: 'all', extract: 'fields' });
  assert.deepEqual(parseNeeds(from({})), FULL);
  assert.equal(parseNeeds(from({ explain: 'some' })), null);
  assert.equal(parseNeeds(from({ explain: '' })), null);
});
