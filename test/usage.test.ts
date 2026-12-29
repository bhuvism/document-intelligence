import assert from 'node:assert/strict';
import { test } from 'node:test';
import { QuotaExhaustedError, WorkersAiClient } from '../src/cloudflare/workers-ai.client';
import type { AppConfig } from '../src/config/config';
import { appFrom, jobFrom } from '../src/analyze/errors';
import { forTask, recordCall, UsageLog, workStarted } from '../src/usage/usage';

const CLEF = '@cf/cloudflare/clef-2';
const READER = '@cf/mistralai/mistral-small-3.1-24b-instruct';
const DEEPSEEK = '@cf/deepseek-ai/deepseek-v4.1-flash-1214';
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const call = (model: string, tokensIn: number, tokensOut = 0, neurons = 0) => recordCall({ model, result: 'ok', tokensIn, tokensOut, neurons, ms: 1, waitMs: 0, retries: 0 });

test('files worked on at the same time keep their numbers apart', async () => {
  const log = new UsageLog();
  const file = (tokens: number, wait: number) => log.track({ app: 'a', route: 'analyze' }, () =>
    Promise.all([1, 2].map((page) => forTask('page type', [page], async () => { await pause(wait); call(CLEF, tokens); }))));
  const [one, two] = await Promise.all([file(100, 20), file(7, 10)]);
  assert.equal(one!.usage.models[0]!.tokensIn, 200);
  assert.equal(two!.usage.models[0]!.tokensIn, 14);
  assert.deepEqual(two!.usage.pages.map((p) => [p.page, p.models[0]!.tokensIn]), [[1, 7], [2, 7]]);
});

test('a call about several pages is divided among them and marked as an estimate', async () => {
  const { usage } = await new UsageLog().track({ app: 'a', route: 'analyze' }, async () => {
    await forTask('read page', [2], async () => call(READER, 10, 4, 1));
    await forTask('explain', [1, 2], async () => call(DEEPSEEK, 100, 50, 8));
  });
  assert.equal(usage.neurons, 9);
  assert.deepEqual(usage.pages.map((p) => p.neurons), [4, 5]);
  assert.deepEqual(usage.pages[0]!.models, [{ model: DEEPSEEK, task: 'explain', tokensIn: 50, tokensOut: 25, neurons: 4, shared: true }]);
  assert.equal(usage.pages[1]!.models[0]!.shared, undefined);
});

test('waiting for a place is kept apart from the work', async () => {
  const log = new UsageLog();
  await log.track({ app: 'a', route: 'read', pageCount: () => 3 }, async () => { await pause(40); workStarted(); await pause(10); });
  const [job] = log.collect(10).records;
  assert.ok(job!.kind === 'job' && job.pageCount === 3 && job.waitMs >= 35 && job.ms < job.waitMs);
});

test('a failed job is recorded with what it used, and records are handed over once', async () => {
  const log = new UsageLog();
  await assert.rejects(log.track({ app: 'folio', route: 'analyze' }, async () => {
    workStarted();
    await forTask('page type', [1], async () => call(CLEF, 5));
    throw new QuotaExhaustedError('used up');
  }));
  const first = log.collect(1);
  assert.equal(first.more, true);
  const second = log.collect(1);
  assert.deepEqual([first.records[0]!.kind, second.records[0]!.kind, second.records[0]!.result, second.more], ['call', 'job', 'quota', false]);
  assert.ok(first.records[0]!.kind === 'call' && first.records[0]!.tokensIn === 5 && first.records[0]!.n === 1);
  assert.equal(second.records[0]!.job, first.records[0]!.job);
  assert.equal(log.collect(1).records.length, 0);
});

test('the client records tokens, neurons and retries of each call', async (t) => {
  const answers = [
    Response.json({ errors: [] }, { status: 500 }),
    Response.json({ success: true, result: { usage: { prompt_tokens: 2111, completion_tokens: 1589 } } }),
    Response.json({ success: true, result: { usage: { input_tokens: 1000 } } }),
    Response.json({ errors: [{ code: 3, message: 'bad input' }] }, { status: 400 }),
  ];
  t.mock.method(globalThis, 'fetch', async () => answers.shift()!);
  const client = new WorkersAiClient({ CLOUDFLARE_ACCOUNT_ID: 'a', CLOUDFLARE_API_TOKEN: 'b' } as AppConfig);
  const log = new UsageLog();
  await log.track({ app: 'a', route: 'analyze' }, async () => {
    await client.run(DEEPSEEK, {});
    await client.run(CLEF, {});
    await client.run(CLEF, {}).catch(() => {});
  });
  const calls = log.collect(9).records.flatMap((r) => (r.kind === 'call' ? [r] : []));
  assert.deepEqual(calls.map((c) => [c.tokensIn, c.tokensOut, Math.round(c.neurons), c.retries, c.result]), [[2111, 1589, 231, 1, 'ok'], [1000, 0, 22, 0, 'ok'], [0, 0, 0, 0, 'failed']]);
});

test('an app name that is not a plain name is not kept', () => {
  assert.deepEqual([appFrom('folio'), appFrom("x' OR 1"), appFrom(undefined)], ['folio', 'unknown', 'unknown']);
});

test('work for a job is recorded under its id, with the time it waited before it got here', async () => {
  const id = '0b6f0c52-6c0c-4b6f-9a53-0c8d1d2f7a11';
  const { usage } = await new UsageLog().track({ app: 'a', route: 'analyze', ...jobFrom(id, '61000') }, async () => workStarted());
  assert.equal(usage.job, id);
  assert.equal(usage.waitSeconds, 61);
  assert.deepEqual(jobFrom('not an id', '5'), {});
  assert.deepEqual(jobFrom(id, 'x'), { id, waitedMs: 0 });
});
