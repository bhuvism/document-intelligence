import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { UsageRecord } from '../src/usage/record.ts';
import { deleteOldUsage, saveUsage } from './usage-store.ts';

function database() {
  const sql = new DatabaseSync(':memory:');
  for (const file of ['0001_usage.sql', '0002_host.sql']) sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  const prepare = (text: string) => ({ bind: (...values: (string | number)[]) => () => sql.prepare(text).run(...values) });
  return { sql, db: { prepare, batch: async (all: (() => unknown)[]) => all.map((run) => run()) } as unknown as D1Database };
}
const common = { job: 'j1', app: 'folio', route: 'analyze', at: 1000, result: 'ok', ms: 4, waitMs: 5 };
const used = { neurons: 9, tokensIn: 30, tokensOut: 3 };
const records: UsageRecord[] = [
  { kind: 'call', ...common, ...used, n: 1, model: 'a', task: 'read page', pages: [2], retries: 1 },
  { kind: 'call', ...common, ...used, n: 2, model: 'b', task: 'explain', pages: [1, 2, 3], retries: 0 },
  { kind: 'call', ...common, ...used, n: 3, model: 'b', task: 'match', pages: [], retries: 0 },
  { kind: 'job', ...common, pageCount: 3 },
];

test('every record is stored exactly once, even if saved twice', async () => {
  const { sql, db } = database();
  await saveUsage(db, records, 'consumer-2');
  await saveUsage(db, records, 'consumer-2');
  assert.deepEqual({ ...sql.prepare('SELECT COUNT(*) AS calls, SUM(tokens_in) AS tokens, SUM(retries) AS retries FROM calls').get() }, { calls: 3, tokens: 90, retries: 1 });
  assert.deepEqual({ ...sql.prepare('SELECT * FROM jobs').get() }, { id: 'j1', at: 1000, app: 'folio', route: 'analyze', result: 'ok', page_count: 3, ms: 4, wait_ms: 5, host: 'consumer-2' });
});

test('usage per page: shared calls are divided', async () => {
  const { sql, db } = database();
  await saveUsage(db, records, 'consumer-2');
  const rows = sql.prepare('SELECT page, SUM(tokens_in) AS tokens, SUM(neurons) AS neurons, MAX(shared) AS shared FROM page_usage GROUP BY page').all().map((r) => ({ ...r }));
  assert.deepEqual(rows, [{ page: 1, tokens: 10, neurons: 3, shared: 1 }, { page: 2, tokens: 40, neurons: 12, shared: 1 }, { page: 3, tokens: 10, neurons: 3, shared: 1 }]);
});

test('records older than 90 days are deleted', async () => {
  const { sql, db } = database();
  await saveUsage(db, records, 'consumer-2');
  await deleteOldUsage(db, 1000 + 90 * 86_400_000);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM calls').get()!.n, 3);
  await deleteOldUsage(db, 1001 + 90 * 86_400_000);
  assert.equal(sql.prepare('SELECT (SELECT COUNT(*) FROM calls) + (SELECT COUNT(*) FROM jobs) AS n').get()!.n, 0);
});
