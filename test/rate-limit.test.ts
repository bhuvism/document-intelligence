import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CallBook } from '../src/cloudflare/call-book';
import { RateLimit } from '../src/cloudflare/rate-limit';
import { WorkersAiClient } from '../src/cloudflare/workers-ai.client';
import type { AppConfig } from '../src/config/config';

const DEEPSEEK = '@cf/deepseek-ai/deepseek-v4.1-flash-1214';
const CLEF = '@cf/cloudflare/clef-2';

function clock() {
  let now = 0;
  return { limit: new RateLimit({ now: () => now, sleep: async (ms) => { now += ms; } }), now: () => now };
}

test('never more calls to a model in any minute than allowed, and other models do not wait', async () => {
  const { limit, now } = clock();
  const starts: number[] = [];
  for (let i = 0; i < 40; i++) { await limit.turn(DEEPSEEK); starts.push(now()); }
  for (const s of starts) assert.ok(starts.filter((x) => x >= s && x < s + 60_000).length <= 18);
  assert.equal(starts[17], 0); // a small burst is not slowed down
  assert.equal(starts[18], 60_000);
  assert.equal(starts[39], 120_000);
  const before = now();
  await limit.turn(CLEF);
  assert.equal(now(), before);
});

test('a refused model is left alone for a while', async () => {
  const { limit, now } = clock();
  limit.pause(DEEPSEEK, 15_000);
  await limit.turn(CLEF);
  assert.equal(now(), 0);
  await limit.turn(DEEPSEEK);
  assert.equal(now(), 15_000);
});

test('a refusal for being too fast is tried again, a used-up daily quota is not', async (t) => {
  const answers = [
    Response.json({ errors: [{ code: 1, message: 'rate limited' }] }, { status: 429, headers: { 'retry-after': '0.01' } }),
    Response.json({ success: true, result: { ok: 1 } }),
    Response.json({ errors: [{ code: 2, message: 'you have used up your daily free allocation of neurons' }] }, { status: 429 }),
  ];
  t.mock.method(globalThis, 'fetch', async () => answers.shift()!);
  const client = new WorkersAiClient({ CLOUDFLARE_ACCOUNT_ID: 'a', CLOUDFLARE_API_TOKEN: 'b' } as AppConfig);
  assert.deepEqual(await client.run(DEEPSEEK, {}), { ok: 1 });
  await assert.rejects(client.run(DEEPSEEK, {}), /daily free allocation/);
  assert.equal(answers.length, 0);
});

test('several containers together stay within the limit when one book counts for all', async (t) => {
  let now = 0;
  const book = new CallBook();
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { model, pauseMs } = JSON.parse(init.body as string) as { model: string; pauseMs?: number };
    if (pauseMs) { book.pause(model, now + pauseMs); return Response.json({ waitMs: 0 }); }
    return Response.json({ waitMs: book.reserve(model, now) - now });
  });
  const starts: number[] = [];
  const container = () => new RateLimit({ url: 'http://limits/', share: 0.5, now: () => now, sleep: async (ms) => { starts.push(now + ms); } });
  const [a, b] = [container(), container()];
  for (let i = 0; i < 30; i++) await (i % 3 ? a : b).turn(DEEPSEEK); // uneven, as in real life
  assert.equal(starts.length, 12, '18 went at once');
  assert.ok(starts.every((s) => s === 60_000));
  now = 200_000;
  a.pause(DEEPSEEK, 15_000);
  await new Promise((r) => setImmediate(r));
  await b.turn(DEEPSEEK);
  assert.equal(starts.at(-1), 215_000, 'a refusal in one container holds back the other');
});

test('without an answer from the shared count, a container keeps to its share', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('down'); });
  let now = 0;
  const errors: string[] = [];
  const limit = new RateLimit({ url: 'http://limits/', share: 0.5, onError: (m) => errors.push(m), now: () => now, sleep: async (ms) => { now += ms; } });
  for (let i = 0; i < 9; i++) await limit.turn(DEEPSEEK);
  assert.equal(now, 0);
  await limit.turn(DEEPSEEK);
  assert.equal(now, 60_000);
  assert.match(errors[0]!, /down/);
});

test('a higher limit for paid models can be set, and other models keep theirs', () => {
  const book = new CallBook({ paidModelCalls: 45 });
  const now = (model: string, calls: number) => Array.from({ length: calls }, () => book.reserve(model, 0)).filter((s) => s === 0).length;
  assert.equal(now(DEEPSEEK, 60), 45);
  assert.equal(now(CLEF, 320), 300);
});
