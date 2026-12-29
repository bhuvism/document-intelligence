import assert from 'node:assert/strict';
import { test } from 'node:test';
import { idleSeconds, shares, withCost } from './cost.mjs';

const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-7, `${actual} is not ${expected}`);
const MIN = 60_000;

test('jobs that overlap share the container, and no second is counted twice', () => {
  // a: 0-10 s, b: 5-15 s, c: 20-30 s
  const s = shares([{ id: 'a', at: 10_000, ms: 10_000 }, { id: 'b', at: 15_000, ms: 10_000 }, { id: 'c', at: 30_000, ms: 10_000 }]);
  assert.deepEqual([...s], [['a', 7.5], ['b', 7.5], ['c', 10]]);
});

test('a job of no length costs no container time', () => {
  assert.equal(shares([{ id: 'a', at: 5, ms: 0 }, { id: 'b', at: 10_000, ms: 10_000 }]).get('a'), 0);
});

test('idle time ends after the quiet minutes, at the next job, or now', () => {
  const jobs = [{ id: 'a', at: 1 * MIN, ms: MIN }, { id: 'b', at: 4 * MIN, ms: MIN }, { id: 'c', at: 60 * MIN, ms: MIN }];
  assert.equal(idleSeconds(jobs, 5 * MIN, 62 * MIN), (2 + 5 + 2) * 60);
  assert.equal(idleSeconds([], 5 * MIN, 0), 0);
  assert.equal(idleSeconds([{ at: 10 * MIN, ms: 10 * MIN }, { at: 2 * MIN, ms: MIN }], 5 * MIN, 10 * MIN), 0); // one inside the other
});

test('the cost of a job is its AI calls and its container time', () => {
  const [job] = withCost([{ id: 'a', at: 32_000, ms: 32_000, neurons: 1054 }]);
  near(job.ai, 0.011594);
  near(job.container, 32 * (3 * 0.0000025 + 4 * 0.00000007 + 0.0000016 + 0.00002)); // one core
  near(job.total, job.ai + job.container);
  assert.equal(withCost([{ id: 'x', at: 1, ms: 0, neurons: null }])[0].total, 0);
});

test('jobs in different containers do not share time, and each container has its own quiet minutes', () => {
  const jobs = [{ id: 'a', at: 10_000, ms: 10_000, host: 'consumer' }, { id: 'b', at: 10_000, ms: 10_000, host: 'consumer-2' }];
  assert.deepEqual([...shares(jobs)], [['a', 10], ['b', 10]]);
  assert.equal(idleSeconds(jobs, 5 * MIN, 60 * MIN), 600);
});
