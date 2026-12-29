// Started by `npm run loadtest -- <test>`; see docs/LOAD-TEST.md.
import http from 'k6/http';
import { fail, sleep } from 'k6';
import exec from 'k6/execution';
import { Counter, Trend } from 'k6/metrics';

const { URL: BASE, KEY, TEST = 'single' } = __ENV;
const REAL = __ENV.REAL === 'yes';
const num = (name, fallback) => Number(__ENV[name] || fallback);
// With fake AI this one takes about as long as a real 6-page file (34 s against 32 s); clear-6 takes 45 s.
const FILE = __ENV.FILE || 'scan-6';
const SIZES = (__ENV.FILES || 'clear-1,clear-6,clear-20,clear-60,scan-1,scan-6,scan-20,scan-60').split(',');

const total = new Trend('file_seconds'); // as the calling app sees it
const waiting = new Trend('wait_seconds'); // for a free place
const done = new Counter('files_done');
const failed = new Counter('files_failed');
const lost = new Counter('connections_lost');

// Files still being read when a test ends may finish.
const patient = { gracefulStop: '20m' };
const perMinute = (rate, duration, more = {}) => ({ executor: 'constant-arrival-rate', rate, timeUnit: '1m', duration, preAllocatedVUs: 20, maxVUs: 400, ...patient, ...more });
const atOnce = (vus, more = {}) => ({ executor: 'per-vu-iterations', vus, iterations: 1, maxDuration: '40m', ...more });

const TESTS = {
  // One file after another, each size once: how do time and cost grow with pages?
  single: () => ({ single: { executor: 'per-vu-iterations', vus: 1, iterations: SIZES.length, maxDuration: '60m', exec: 'sizes' } }),
  // 5, 10, 15 ... files a minute, three minutes each: from where do files have to wait?
  rising: () => ({
    rising: {
      executor: 'ramping-arrival-rate', startRate: 5, timeUnit: '1m', preAllocatedVUs: 20, maxVUs: 400, ...patient,
      stages: Array.from({ length: num('UPTO', 20) / 5 }, (_, i) => [{ duration: '0s', target: (i + 1) * 5 }, { duration: `${num('MINUTES', 3)}m`, target: (i + 1) * 5 }]).flat(),
    },
  }),
  // Quiet traffic, then many files at one moment: do they wait, or fail?
  spike: () => ({ quiet: perMinute(5, '1m'), spike: atOnce(num('COUNT', 100), { startTime: '1m' }) }),
  // The same traffic for a long time: does memory or time keep growing? Also for the restart test.
  steady: () => ({ steady: perMinute(num('RATE', 10), `${num('MINUTES', 60)}m`) }),
  // App A sends many files at once while app B sends one now and then: how long does B wait?
  apps: () => ({ a: atOnce(num('COUNT', 40), { env: { APP: 'a' } }), b: perMinute(2, '4m', { env: { APP: 'b' }, startTime: '5s' }) }),
};
/** Tests that would cost real money, or crowd out the live service, with real AI. */
const FAKE_ONLY = ['spike', 'steady', 'apps'];
if (!TESTS[TEST]) throw new Error(`no test "${TEST}"; choose from ${Object.keys(TESTS).join(', ')}`);

// k6 only reports numbers per file or app if they are named here.
const named = TEST === 'single' ? SIZES.map((s) => `file:${s}`) : TEST === 'apps' ? ['app:a', 'app:b'] : [];
export const options = {
  scenarios: TESTS[TEST](),
  setupTimeout: '10m',
  summaryTrendStats: ['count', 'med', 'p(95)', 'max'],
  thresholds: Object.fromEntries([
    ['files_failed', ['count<1']],
    ...(TEST === 'steady' || TEST === 'rising' ? [['file_seconds', ['p(95)<120']]] : []),
    ...named.flatMap((tag) => [[`file_seconds{${tag}}`, ['max>=0']], [`wait_seconds{${tag}}`, ['max>=0']]]),
  ]),
};

const POLL_S = 3;
/** What the files are needed for, such as EXPLAIN=special EXTRACT=fields. */
const NEEDS = ['EXPLAIN', 'EXTRACT'].filter((n) => __ENV[n]).map((n) => `&${n.toLowerCase()}=${__ENV[n]}`).join('');
/** So many requests in a row without an answer, and the test gives up on the file: about 5 minutes. */
const MAX_LOST = 40;

/** One request. No answer, or one from a service that is just restarting, only means: ask again. */
function ask(method, query, headers) {
  for (let tries = 1; ; tries++) {
    const res = http.request(method, `${BASE}/run?${query}`, null, { headers: { Authorization: `Bearer ${KEY}`, ...headers }, timeout: '30s' });
    if (res.status !== 0 && res.status < 500) {
      try {
        return { ...res.json(), status: res.status };
      } catch {
        // not from our Worker
      }
    }
    if (tries === MAX_LOST) return { status: res.status, error: res.error || 'no answer' };
    lost.add(1);
    sleep(POLL_S);
  }
}

/** Sends a file, gets a job ID, and asks for the result until it is there, as an app would. */
function send(file, app) {
  const sent = ask('POST', `file=${file}&app=${app}${NEEDS}`, { 'Idempotency-Key': `${Date.now()}-${Math.random()}` });
  if (sent.status !== 202) return sent;
  for (;;) {
    sleep(POLL_S);
    const now = ask('GET', `job=${sent.job}&app=${app}`);
    if (now.status !== 200 || now.state === 'failed') return { ...now, job: sent.job, status: now.status === 200 ? 'failed' : now.status };
    if (now.state === 'done') return { ...now, job: sent.job };
  }
}

/** One small file first: it checks the key, wakes the container and shows which AI is on. */
export function setup() {
  const r = send('clear-1', 'a');
  if (r.status !== 200) fail(`the first file failed: ${r.status} ${r.error}`);
  if (r.ai === 'real' && !REAL) fail('The test copy uses REAL AI, which costs money. Add REAL=yes, or go back with: npm run loadtest:setup');
  if (r.ai === 'fake' && REAL) fail('The test copy uses fake AI. Switch with: npm run loadtest:setup -- real');
  if (r.ai === 'real' && FAKE_ONLY.includes(TEST)) fail(`"${TEST}" only runs with fake AI. Switch with: npm run loadtest:setup`);
  console.log(`${r.ai} AI, container awake`);
}

function one(file, app) {
  const start = Date.now();
  const r = send(file, app);
  const seconds = (Date.now() - start) / 1000;
  const tags = { file, app };
  if (r.status === 200) {
    done.add(1, tags);
    total.add(seconds, tags);
    waiting.add(r.waitSeconds, tags);
    console.log(`app ${app}, ${file}: ready after ${seconds.toFixed(0)} s, of which ${r.waitSeconds} s waiting (job ${r.job})`);
  } else {
    failed.add(1, tags);
    console.error(`app ${app}, ${file}: FAILED after ${seconds.toFixed(0)} s: ${r.status} ${r.error}${r.job ? ` (job ${r.job})` : ''}`);
  }
}

export default function () {
  one(FILE, __ENV.APP || 'a');
}

export function sizes() {
  one(SIZES[exec.scenario.iterationInTest], 'a');
}

export function handleSummary({ metrics }) {
  const count = (name) => (metrics[name] ? metrics[name].values.count : 0);
  const cell = (v) => String(v).padStart(10);
  const row = (label, tag = '') => {
    const t = metrics[`file_seconds${tag}`];
    const w = metrics[`wait_seconds${tag}`];
    if (!t || !t.values.count) return `${label.padEnd(12)}  nothing finished`;
    return label.padEnd(12) + [t.values.count, ...['med', 'p(95)', 'max'].map((k) => t.values[k].toFixed(0)), w.values.max.toFixed(0)].map(cell).join('');
  };
  return {
    stdout: ['', `Test "${TEST}": ${count('files_done')} finished, ${count('files_failed')} failed`,
      `${count('connections_lost')} request(s) got no answer and were repeated`, '',
      `${'seconds'.padEnd(12)}${['files', 'typical', '95% under', 'slowest', 'max wait'].map(cell).join('')}`,
      row('all'), ...named.map((tag) => row(tag.replace(':', ' '), `{${tag}}`)), '', 'Tokens, cost and slow models: npm run usage -- --test', ''].join('\n'),
  };
}
