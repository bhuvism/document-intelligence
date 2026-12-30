// Sends one made-up page to the test copy and waits for the result: does a fresh deploy really work?
// Needs LOAD_TEST_URL and LOAD_TEST_KEY (load-test/.env has them after `npm run loadtest:setup`).
import { randomUUID } from 'node:crypto';

const { LOAD_TEST_URL, LOAD_TEST_KEY } = process.env;
if (!LOAD_TEST_URL || !LOAD_TEST_KEY) fail('LOAD_TEST_URL or LOAD_TEST_KEY is missing');
const LIMIT_MS = Number(process.env.SMOKE_LIMIT_MS) || 5 * 60_000; // the container has to start first
const EVERY_MS = Number(process.env.SMOKE_EVERY_MS) || 3_000;
const started = Date.now();
// One key for all tries, so that a repeated request is still the same job.
const key = randomUUID();

const { job } = await ask('POST', 'file=clear-1&app=a', (r) => r.job);
const done = await ask('GET', `job=${job}&app=a`, (r) => r.state === 'done' || r.state === 'failed');
if (done.state !== 'done') fail(`the job failed: ${done.error}`);
if (done.pages !== 1) fail(`expected 1 page, got ${done.pages}`);
if (done.ai !== 'fake') fail('the test copy uses real AI, which costs money: run npm run loadtest:setup');
console.log(`ok: one page read in ${Math.round((Date.now() - started) / 1000)} s`);

/** Repeats a request until the answer is the one we wait for. Only a wrong key or request ends it early. */
async function ask(method, query, ready) {
  let last = 'no answer';
  while (Date.now() - started < LIMIT_MS) {
    try {
      const res = await fetch(new URL(`/run?${query}`, LOAD_TEST_URL), {
        method, headers: { Authorization: `Bearer ${LOAD_TEST_KEY}`, 'Idempotency-Key': key }, signal: AbortSignal.timeout(30_000),
      });
      const body = await res.json();
      if (res.status === 400 || res.status === 401) fail(`HTTP ${res.status}: ${body.error}`);
      if (res.ok && ready(body)) return body;
      last = `HTTP ${res.status}, ${body.state ?? body.error}`;
    } catch (err) {
      last = err.message;
    }
    await new Promise((resolve) => setTimeout(resolve, EVERY_MS));
  }
  fail(`not ready after ${LIMIT_MS / 1000} s (${last})`);
}

function fail(message) {
  console.error(`Smoke test failed: ${message}`);
  process.exit(1);
}
