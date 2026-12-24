// Stops a secrets upload that would deploy a broken service. Prints no values.
import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

const file = '.env.production';
if (!existsSync(file)) fail(`${file} not found; copy ${file}.example`);
const env = parseEnv(readFileSync(file, 'utf8'));
const keys = Object.keys(parseEnv(readFileSync(`${file}.example`, 'utf8')));
const empty = keys.filter((k) => !env[k]);
if (empty.length) fail(`empty in ${file}: ${empty.join(', ')}`);
if (/localhost|127\.0\.0\.1|\[::1\]/.test(env.MONGO_URI)) fail('MONGO_URI points at this machine');
console.log(`${file} looks complete`);

function fail(message) {
  console.error(message);
  process.exit(1);
}
