// Packs flow-local into one CommonJS file for the app bundle, with the keychain helper.
import { cp, mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';

const root = new URL('..', import.meta.url).pathname;
const out = join(root, 'dist', 'bundle');
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await build({
  entryPoints: [join(root, 'dist', 'cli.js')], outfile: join(out, 'flow-local.cjs'),
  bundle: true, platform: 'node', format: 'cjs', target: 'node24', legalComments: 'none',
});
const helper = join(root, 'dist', 'native', 'flow-keychain');
if (existsSync(helper)) await cp(helper, join(out, 'flow-keychain'));
