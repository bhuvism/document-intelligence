// npm run loadtest -- <test> [NAME=value ...]
// npm run loadtest -- crash: ends the containers in the middle of a test that runs in another terminal
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

const file = new URL('.env', import.meta.url);
if (!existsSync(file)) fail('Run this first: npm run loadtest:setup');
const { LOAD_TEST_URL: URL_, LOAD_TEST_KEY: KEY } = parseEnv(readFileSync(file, 'utf8'));
if (!URL_ || !KEY) fail('load-test/.env is incomplete; run: npm run loadtest:setup');
const [test = 'single', ...options] = process.argv.slice(2);
if (test === 'crash') await crash();
const wrong = options.find((o) => !/^[A-Z]+=/.test(o));
if (wrong) fail(`"${wrong}" is not NAME=value`);

// The key goes through the environment, so it is not in the list of running programs.
const run = spawnSync('k6', ['run', '-e', `TEST=${test}`, ...options.flatMap((o) => ['-e', o]), new URL('k6.js', import.meta.url).pathname], { stdio: 'inherit', env: { ...process.env, URL: URL_, KEY } });
if (run.error) fail('k6 is not installed: brew install k6');
process.exit(run.status ?? 1);

async function crash() {
  const res = await fetch(new URL('/crash', URL_), { method: 'POST', headers: { Authorization: `Bearer ${KEY}` } }).catch((err) => fail(`No answer: ${err.message}`));
  if (!res.ok) fail(`Not done: HTTP ${res.status}. After a change to the code, or with real AI, run first: npm run loadtest:setup`);
  const hosts = await res.json();
  for (const { container, files } of hosts) console.log(`${container}: ended, with ${files} file(s) in progress`);
  if (hosts.every((h) => h.files === 0)) fail('Nothing was interrupted. Run this while a test is running.');
  console.log('These files must start again and finish. In the test, they show many seconds "waiting".');
  process.exit(0);
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
