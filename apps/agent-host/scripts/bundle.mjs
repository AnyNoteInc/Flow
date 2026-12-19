// Packs the agent host into one CommonJS file for the stand image, with the recorded
// transcript next to it. The host has no native dependencies.
import { cp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { build } from 'esbuild';

const root = new URL('..', import.meta.url).pathname;
const out = join(root, 'dist', 'bundle');
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await build({
  entryPoints: [join(root, 'dist', 'cli.js')], outfile: join(out, 'agent-host.cjs'),
  bundle: true, platform: 'node', format: 'cjs', target: 'node24', legalComments: 'none',
});
await cp(join(root, 'fixtures', 'replay.json'), join(out, 'replay.json'));
