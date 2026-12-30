// node scripts/pin-image.mjs <config> <image@sha256:...>: writes a copy of a wrangler config that uses exactly
// this image instead of building one, and prints its name. The pipeline deploys what it has tested that way.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function pinImage(config, image) {
  if (!/^registry\.cloudflare\.com\/[a-z0-9]+\/[a-z0-9._\/-]+@sha256:[a-f0-9]{64}$/.test(image)) throw new Error('not an image in the Cloudflare registry with its sha256');
  const dockerfiles = config.match(/"dockerfile"\s*:\s*"[^"]*"/g) ?? [];
  if (dockerfiles.length !== 1) throw new Error(`expected one "dockerfile" in the config, found ${dockerfiles.length}`);
  return config.replace(dockerfiles[0], `"image": "${image}"`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [source, image] = process.argv.slice(2);
  // Next to the original: paths in a wrangler config are relative to it.
  const target = source.replace(/\.jsonc$/, '.pinned.jsonc');
  if (target === source) throw new Error('the config has to be a .jsonc file');
  writeFileSync(target, pinImage(readFileSync(source, 'utf8'), image));
  console.log(target);
}
