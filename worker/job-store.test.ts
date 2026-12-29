import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { JobStore, KEEP_MS, type Sql } from './job-store.ts';

function board() {
  const db = new DatabaseSync(':memory:');
  const sql = { exec: (query: string, ...values: (string | number | null)[]) => { const rows = db.prepare(query).all(...values); return { toArray: () => rows }; } } as Sql;
  const store = new JobStore(sql);
  const add = (id: string, app = 'a', dedupe = id) => store.add({ id, app, dedupe, source: null, needs: null }, 1000);
  return { sql, store, add };
}
const later = 1_000_000;

test('a repeated request is the same job, unless it failed or comes from another app', () => {
  const { store, add } = board();
  assert.deepEqual(add('1', 'a', 'x'), { id: '1', state: 'waiting' });
  assert.deepEqual(add('2', 'a', 'x'), { id: '1', state: 'waiting' });
  assert.equal(add('3', 'b', 'x').id, '3');
  store.end('1', null, 2000);
  assert.deepEqual(add('4', 'a', 'x'), { id: '1', state: 'done' });
  store.end('3', 'unreadable', 2000);
  assert.equal(add('5', 'b', 'x').id, '5');
  assert.equal(store.find('1', 'b'), null, 'another app cannot see it');
});

test('no more jobs than places, and an app with few files does not wait behind a busy one', () => {
  const { store, add } = board();
  for (const id of ['a1', 'a2', 'a3', 'a4']) add(id);
  add('b1', 'b');
  add('b2', 'b');
  const taken = Array.from({ length: 5 }, () => store.claim(4, 1, later)?.id);
  assert.deepEqual(taken, ['a1', 'b1', 'a2', 'b2', undefined]);
  store.end('a1', null, later);
  assert.equal(store.claim(4, 1, later)?.id, 'a3');
});

test('an interrupted job is tried again after a pause, the last time alone, and then given up', () => {
  const { store, add } = board();
  add('bad');
  add('good');
  const interrupt = (now: number) => {
    const job = store.claim(8, 1, now)!;
    assert.equal(job.id, 'bad');
    return store.interrupted(job, now);
  };
  assert.equal(interrupt(10_000), 'waiting');
  const good = store.claim(8, 1, 10_001)!;
  assert.equal(good.id, 'good', 'others go on during the pause');
  store.end('good', null, 10_002);
  assert.equal(interrupt(20_000), 'waiting');

  add('other');
  const other = store.claim(8, 1, 20_001)!;
  assert.equal(other.id, 'other');
  assert.equal(store.claim(8, 1, 40_000), null, 'waits until nobody else is working');
  store.end('other', null, 40_000);
  add('third');
  const last = store.claim(8, 1, 40_001)!;
  assert.deepEqual([last.id, last.attempts], ['bad', 3]);
  assert.equal(store.claim(8, 1, 40_001), null, 'nobody starts beside it');
  assert.equal(store.interrupted(last, 40_002), 'failed');
  assert.equal(store.find('bad', 'a')!.error, 'unavailable');
  assert.equal(store.claim(8, 1, 40_003)?.id, 'third');
});

test('a restarted board takes up what was in progress', () => {
  const { sql, store, add } = board();
  add('1');
  store.claim(8, 1, later);
  const again = new JobStore(sql);
  again.recover(later);
  assert.equal(again.claim(8, 1, later), null);
  assert.equal(again.claim(8, 1, later + 5_000)?.id, '1');
});

test('the board wakes up for a pause, for work and for old jobs, and otherwise sleeps', () => {
  const { store, add } = board();
  assert.equal(store.nextCheck(later, 30_000), null);
  add('1');
  assert.equal(store.nextCheck(later, 30_000), later + 30_000);
  store.interrupted(store.claim(8, 1, later)!, later);
  assert.equal(store.nextCheck(later, 30_000), later + 5_000);
  store.end('1', null, later);
  assert.equal(store.nextCheck(later, 30_000), later + KEEP_MS);
  assert.deepEqual(store.expired(later + KEEP_MS - 1, 10), []);
  assert.deepEqual(store.expired(later + KEEP_MS, 10), ['1']);
});

test('a second container is used only when the first is full, and fairness counts both', () => {
  const { store, add } = board();
  for (const id of ['a1', 'a2', 'a3', 'a4']) add(id);
  add('b1', 'b');
  const take = () => { const j = store.claim(2, 2, later); return j && `${j.id}@${j.host}`; };
  assert.deepEqual([take(), take(), take(), take(), take()], ['a1@0', 'b1@0', 'a2@1', 'a3@1', null]);
  store.end('b1', null, later);
  assert.equal(take(), 'a4@0', 'the place that became free');
});

test('a last try has a container for itself while the other goes on', () => {
  const { store, add } = board();
  add('bad');
  for (const at of [10_000, 20_000]) store.interrupted(store.claim(1, 2, at)!, at);
  add('good');
  assert.equal(store.claim(8, 2, 20_001)!.id, 'good');
  const last = store.claim(8, 2, 40_000)!;
  assert.deepEqual([last.id, last.attempts, last.host], ['bad', 3, 1]);
  add('third');
  assert.equal(store.claim(8, 2, 40_000)!.host, 0, 'not beside the last try');
});

test('a list made by an older version still works', () => {
  const { sql, store, add } = board();
  add('old');
  sql.exec('ALTER TABLE jobs DROP COLUMN host');
  sql.exec('ALTER TABLE jobs DROP COLUMN needs');
  const again = new JobStore(sql);
  again.recover(later);
  assert.deepEqual([again.claim(8, 2, later)!.id, store.find('old', 'a')!.host, store.find('old', 'a')!.needs], ['old', 0, null]);
});
