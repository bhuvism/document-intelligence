import type { UsageRecord } from '../src/usage/record.ts';

const KEEP_MS = 90 * 24 * 60 * 60 * 1000;

/** Saves records. Saving the same ones again changes nothing, so a failed attempt can be repeated. */
export async function saveUsage(db: D1Database, records: UsageRecord[], host: string): Promise<void> {
  if (records.length === 0) return;
  const of = (kind: UsageRecord['kind']) => JSON.stringify(records.filter((r) => r.kind === kind));
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO jobs (id, at, app, route, result, page_count, ms, wait_ms, host)
      SELECT value->>'job', value->>'at', value->>'app', value->>'route', value->>'result', value->>'pageCount', value->>'ms', value->>'waitMs', ? FROM json_each(?)`).bind(host, of('job')),
    db.prepare(`INSERT OR IGNORE INTO calls (job, n, at, model, task, pages, result, tokens_in, tokens_out, neurons, ms, wait_ms, retries)
      SELECT value->>'job', value->>'n', value->>'at', value->>'model', value->>'task', value->'pages', value->>'result', value->>'tokensIn', value->>'tokensOut',
             value->>'neurons', value->>'ms', value->>'waitMs', value->>'retries' FROM json_each(?)`).bind(of('call')),
  ]);
}

export async function deleteOldUsage(db: D1Database, now: number): Promise<void> {
  const before = now - KEEP_MS;
  await db.batch([db.prepare('DELETE FROM calls WHERE at < ?').bind(before), db.prepare('DELETE FROM jobs WHERE at < ?').bind(before)]);
}
