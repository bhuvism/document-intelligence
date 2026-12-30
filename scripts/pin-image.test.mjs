import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { pinImage } from './pin-image.mjs';

const image = `registry.cloudflare.com/abc123/document-intelligence@sha256:${'a'.repeat(64)}`;

for (const file of ['wrangler.jsonc', 'wrangler.test.jsonc']) {
  test(`${file} can be deployed with a finished image`, () => {
    const pinned = pinImage(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), image);
    assert.ok(pinned.includes(`"image": "${image}"`));
    assert.ok(!pinned.includes('"dockerfile"'));
  });
}

test('only an exact image is accepted, never a tag that can move', () => {
  const config = '{ "dockerfile": "./Dockerfile" }';
  assert.throws(() => pinImage(config, 'registry.cloudflare.com/abc123/document-intelligence:latest'));
  assert.throws(() => pinImage(config, `ghcr.io/x/y@sha256:${'a'.repeat(64)}`));
  assert.throws(() => pinImage('{}', image));
});
