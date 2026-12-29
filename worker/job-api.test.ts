import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { FULL, type Needs } from '../src/pipeline/needs.ts';
import { fileKey, jobApi, resultKey, type Board } from './job-api.ts';
import { JobStore, type Sql } from './job-store.ts';

function service() {
  const db = new DatabaseSync(':memory:');
  const store = new JobStore({ exec: (query: string, ...values: (string | number | null)[]) => { const rows = db.prepare(query).all(...values); return { toArray: () => rows }; } } as Sql);
  const kept = new Map<string, Buffer>();
  const files = {
    put: async (key: string, body: BodyInit) => { const data = Buffer.from(await new Response(body).arrayBuffer()); kept.set(key, data); return { etag: createHash('md5').update(data).digest('hex') }; },
    get: async (key: string) => (kept.has(key) ? { text: async () => kept.get(key)!.toString() } : null),
    delete: async (keys: string | string[]) => { for (const key of [keys].flat()) kept.delete(key); },
  } as unknown as R2Bucket;
  const board: Board = {
    add: async (job) => store.add(job, 1),
    find: async (id, app) => store.find(id, app),
    remove: async (id, app) => { const found = !!store.find(id, app); if (found) store.delete(id); return found; },
  };
  const call = async (method: string, path: string, body?: BodyInit, { app = 'a', ...headers }: Record<string, string> = {}, needs: Needs = FULL) => {
    const res = await jobApi(new Request(`https://x${path}`, { method, body, headers }), app, needs, board, files);
    return { status: res.status, body: res.status === 204 ? null : ((await res.json()) as Record<string, any>) };
  };
  return { store, kept, call };
}

test('a file becomes a job, and its result can be asked for until it is there', async () => {
  const { store, kept, call } = service();
  const { status, body } = await call('POST', '/jobs', 'the file');
  assert.equal(status, 202);
  const { job } = body!;
  assert.equal(kept.get(fileKey(job))!.toString(), 'the file');
  assert.deepEqual((await call('GET', `/jobs/${job}`)).body, { job, state: 'waiting' });
  assert.equal((await call('GET', `/jobs/${job}`, undefined, { app: 'b' })).status, 404);

  kept.set(resultKey(job), Buffer.from('{"pageCount":1}'));
  store.end(job, null, 2);
  assert.deepEqual((await call('GET', `/jobs/${job}`)).body, { job, state: 'done', result: { pageCount: 1 } });
  assert.equal((await call('DELETE', `/jobs/${job}`, undefined, { app: 'b' })).status, 404);
  assert.equal((await call('DELETE', `/jobs/${job}`)).status, 204);
  assert.equal((await call('GET', `/jobs/${job}`)).status, 404);
});

test('sending a file again gives the same job and leaves no second copy', async () => {
  const { store, kept, call } = service();
  const send = async (file: string, headers = {}) => (await call('POST', '/jobs', file, headers)).body!.job as string;
  const first = await send('one');
  assert.equal(await send('one'), first);
  assert.notEqual(await send('two'), first);
  assert.notEqual(await send('one', { app: 'b' }), first);
  const keyed = await send('one', { 'Idempotency-Key': 'k1' });
  assert.notEqual(keyed, first, 'a new key asks for a new job');
  assert.equal(await send('one', { 'Idempotency-Key': 'k1' }), keyed);
  assert.equal(kept.size, 4);
  store.end(first, 'failed', 2);
  assert.deepEqual((await call('GET', `/jobs/${first}`)).body, { job: first, state: 'failed', error: 'failed' });
  assert.notEqual(await send('one'), first, 'a failed job may be sent again');
});

test('files in R2 are named, not copied; bad requests are refused', async () => {
  const { store, kept, call } = service();
  const ref = JSON.stringify({ bucket: 'uploads', key: 'doc-1' });
  const { body } = await call('POST', '/jobs/object', ref);
  assert.equal(store.find(body!.job, 'a')!.source, ref);
  assert.equal((await call('POST', '/jobs/object', ref)).body!.job, body!.job);
  assert.equal(kept.size, 0);
  assert.equal((await call('POST', '/jobs/object', '{"bucket":"uploads"}')).status, 400);
  assert.equal((await call('POST', '/jobs', '')).body!.error, 'empty');
  assert.equal((await call('POST', '/jobs', 'x', { 'Content-Length': String(26 * 1024 * 1024) })).status, 413);
  assert.equal((await call('POST', '/jobs', Buffer.alloc(26 * 1024 * 1024))).status, 413);
  assert.equal((await call('POST', '/jobs', 'x', { 'Idempotency-Key': 'a b' })).status, 400);
  assert.equal((await call('GET', '/jobs/nonsense')).status, 404);
  assert.equal((await call('PUT', '/jobs', 'x')).status, 404);
});

test('the same file for other needs is another job, and the job keeps what it is for', async () => {
  const { store, call } = service();
  const light: Needs = { explain: 'none', extract: 'fields' };
  const send = async (needs?: Needs) => (await call('POST', '/jobs', 'one', {}, needs)).body!.job as string;
  const full = await send();
  const small = await send(light);
  assert.notEqual(small, full);
  assert.equal(await send(light), small);
  assert.equal(await send(), full);
  assert.deepEqual(JSON.parse(store.find(small, 'a')!.needs!), light);
});
