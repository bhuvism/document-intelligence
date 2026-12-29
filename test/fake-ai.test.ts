import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { Advisor } from '../src/cloudflare/advisor';
import { BodyMapper } from '../src/cloudflare/body-mapper';
import { ClairicExtractor } from '../src/cloudflare/clairic';
import { ClefClassifier } from '../src/cloudflare/clef';
import { FakeAi } from '../src/cloudflare/fake-ai';
import { Matcher } from '../src/cloudflare/matcher';
import { RangePicker } from '../src/cloudflare/range-picker';
import { PageReader } from '../src/cloudflare/reader';
import { loadConfig } from '../src/config/config';
import { parseDocTypes } from '../src/doc-types/doc-types';
import { DocumentPipeline } from '../src/pipeline/document.pipeline';
import { UsageLog } from '../src/usage/usage';

const settings = { CLOUDFLARE_ACCOUNT_ID: 'x', CLOUDFLARE_API_TOKEN: 'x', MONGO_URI: 'mongodb://unused' };

test('a file goes through every step on fake AI, without a network call and without a price', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => assert.fail('fake AI must not use the network'));
  const real = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (work: () => void, ms = 0) => real(work, ms / 100));
  const config = loadConfig({ ...settings, FAKE_AI: 'true' });
  const types = parseDocTypes(JSON.parse(readFileSync('mongo/document-types.sample.json', 'utf8')));
  const ai = new FakeAi(config);
  const matcher = new Matcher(ai, config);
  const pipeline = new DocumentPipeline(new ClefClassifier(ai, types), new ClairicExtractor(ai), config, types, new PageReader(ai), new RangePicker(matcher), new BodyMapper(matcher), new Advisor(matcher));
  const doc = await PDFDocument.create();
  for (let i = 0; i < 4; i++) doc.addPage([300, 400]).drawText(`Page ${i + 1}`);
  const bytes = Buffer.from(await doc.save());

  const { result, usage } = await new UsageLog().track({ app: 'test', route: 'analyze' }, () => pipeline.process(bytes));
  assert.equal(result.pageCount, 4);
  assert.ok(result.segments.every((s) => s.content && s.fields && s.insights?.kind === 'document'));
  assert.deepEqual(usage.models.map((m) => m.model).sort(), ['fake/clairic', 'fake/clef-2', 'fake/deepseek-v4.1-flash-1214', 'fake/mistral-small-3.1-24b-instruct']);
  assert.equal(usage.neurons, 0);
});

test('fake answers can never reach real emails', () => {
  assert.throws(() => loadConfig({ ...settings, FAKE_AI: 'true', QUEUE_ENABLED: 'true', SQS_QUEUE_URL: 'https://x' }), /FAKE_AI/);
});
