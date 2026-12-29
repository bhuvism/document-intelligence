// npm run loadtest:setup [-- real]: puts the test copy and the test Worker on Cloudflare. Safe to repeat.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

const mode = process.argv[2] ?? 'fake';
if (!['fake', 'real'].includes(mode)) fail('Choose "fake" or "real"');
if (!existsSync('.env.production')) fail('.env.production not found; it holds the settings that the test copy shares with the live service');
const live = parseEnv(readFileSync('.env.production', 'utf8'));
// Nothing for the email queue or for stored files: the test copy has no use for them.
const secrets = Object.fromEntries(['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN', 'MONGO_URI', 'MONGO_DB_NAME'].filter((k) => live[k]).map((k) => [k, live[k]]));

const file = new URL('.env', import.meta.url);
const key = (existsSync(file) && parseEnv(readFileSync(file, 'utf8')).LOAD_TEST_KEY) || randomBytes(24).toString('hex');
const COPY = ['-c', 'wrangler.test.jsonc'];
const DOOR = ['-c', 'load-test/wrangler.jsonc'];

if (!existsSync(new URL('files/scan-60.pdf', import.meta.url))) await import('./make-files.mjs');
step('1/6 Its place for files');
await bucket('document-intelligence-test-jobs');
step(`2/6 The test copy, with ${mode} AI`);
await wrangler(['deploy', ...COPY, '--var', `FAKE_AI:${mode === 'fake'}`]);
step('3/6 Its usage tables');
await wrangler(['d1', 'migrations', 'apply', 'USAGE_DB', '--remote', ...COPY]);
step('4/6 Its settings');
await wrangler(['secret', 'bulk', ...COPY], JSON.stringify(secrets));
step('5/6 The test Worker');
const output = await wrangler(['deploy', ...DOOR]);
step('6/6 Its key');
await wrangler(['secret', 'bulk', ...DOOR], JSON.stringify({ LOAD_TEST_KEY: key }));

const url = output.match(/https:\/\/document-intelligence-load-test\.[\w.-]+\.workers\.dev/)?.[0];
if (!url) fail('Deployed, but wrangler named no workers.dev address. Is workers.dev switched on for this account?');
writeFileSync(file, `LOAD_TEST_URL=${url}\nLOAD_TEST_KEY=${key}\n`, { mode: 0o600 });
console.log(`\nReady, with ${mode} AI. Try: npm run loadtest -- single${mode === 'real' ? ' REAL=yes' : ' FILES=clear-1,clear-6'}`);

function step(title) {
  console.log(`\n=== ${title}`);
}

/** Creates the bucket unless it is there. Whatever is left in it goes after a week. */
async function bucket(name) {
  const known = await wrangler(['r2', 'bucket', 'list'], undefined, true);
  if (new RegExp(`^name:\\s+${name}\\s*$`, 'm').test(known)) return console.log('already there');
  await wrangler(['r2', 'bucket', 'create', name]);
  await wrangler(['r2', 'bucket', 'lifecycle', 'add', name, 'leftovers', '--expire-days', '7', '--force']);
}

/** Uses your `wrangler login`; the token in .env is only for Workers AI. */
function wrangler(args, input, quiet = false) {
  return new Promise((resolve) => {
    const run = spawn('npx', ['wrangler', ...args, '--env-file', '/dev/null'], { stdio: [input ? 'pipe' : 'inherit', 'pipe', 'inherit'] });
    let seen = '';
    run.stdout.on('data', (data) => {
      seen += data;
      if (!quiet) process.stdout.write(data);
    });
    if (input) run.stdin.end(input);
    run.on('close', (code) => (code === 0 ? resolve(seen) : fail(`\nStopped: wrangler ${args[0]} did not succeed. It is safe to run this again.`)));
  });
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
