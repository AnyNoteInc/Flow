// Packs the team core into one CommonJS file for the stand image. better-sqlite3 stays
// external: the image installs it from stand/runtime/package-lock.json, which must pin
// the same version as @flow/db. Its npm package ships N-API prebuilds, no install script.
import { cp, mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { build } from 'esbuild';

const root = new URL('..', import.meta.url).pathname;
const out = join(root, 'dist', 'bundle');
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await build({
  entryPoints: [join(root, 'dist', 'cli.js')], outfile: join(out, 'team.cjs'),
  bundle: true, platform: 'node', format: 'cjs', target: 'node24', external: ['better-sqlite3'], legalComments: 'none',
});
await cp(join(root, '..', '..', 'packages', 'db', 'migrations', 'team'), join(out, 'migrations'), { recursive: true });
const stand = join(root, '..', '..', 'stand', 'runtime');
const db = JSON.parse(await readFile(join(root, '..', '..', 'packages', 'db', 'package.json'), 'utf8'));
const lock = JSON.parse(await readFile(join(stand, 'package-lock.json'), 'utf8'));
if (lock.packages['node_modules/better-sqlite3']?.version !== db.dependencies['better-sqlite3'])
  throw new Error('stand/runtime/package-lock.json must pin the better-sqlite3 version of @flow/db');
for (const file of ['package.json', 'package-lock.json']) await cp(join(stand, file), join(out, file));
