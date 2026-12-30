import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { loadConfig } from '../dist/src/config/config.js';

// Takes out the comments, but not a // inside a text such as "https://".
const vars = (file) => JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').replace(/("(?:\\.|[^"\\])*")|\/\/.*/g, '$1')).vars;
const live = vars('wrangler.jsonc');
const copy = vars('wrangler.test.jsonc');
// Set in Cloudflare, not in these files.
const secrets = { CLOUDFLARE_ACCOUNT_ID: 'x', CLOUDFLARE_API_TOKEN: 'x', MONGO_URI: 'x' };

// The smoke test runs with the settings of the test copy, so it cannot find a wrong one of the live service.
for (const [name, settings] of Object.entries({ 'live service': live, 'test copy': copy })) {
  test(`the ${name} starts with its settings`, () => {
    assert.doesNotThrow(() => loadConfig({ ...settings, ...secrets }));
  });
}

test('the test copy works with the same settings as the live service', () => {
  const { QUEUE_ENABLED, FAKE_AI, ...tested } = copy; // the two that make it a test copy
  const { AWS_REGION, ATTACHMENT_STORE, ANALYZE_BUCKETS, ...used } = live; // emails and stored files, which it has no use for
  assert.deepEqual(tested, used);
});
