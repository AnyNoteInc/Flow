// Packs the cache into one CommonJS file for the stand image; it has no native dependencies.
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { build } from 'esbuild';

const root = new URL('..', import.meta.url).pathname;
const out = join(root, 'dist', 'bundle');
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await build({
  entryPoints: [join(root, 'dist', 'cli.js')], outfile: join(out, 'turbo-cache.cjs'),
  bundle: true, platform: 'node', format: 'cjs', target: 'node24', legalComments: 'none',
});
