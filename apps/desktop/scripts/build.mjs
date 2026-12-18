import { installKeyring } from './keyring.mjs';
import { installSqlite } from './sqlite.mjs';
import { cp, rm } from 'node:fs/promises';
import { build } from 'esbuild';

// A sandboxed preload can require Electron, but cannot import local modules.
await rm('dist', { recursive: true, force: true });
await build({
  entryPoints: ['src/index.ts', 'src/preload.ts'],
  outdir: 'dist',
  outExtension: { '.js': '.cjs' },
  bundle: true,
  platform: 'node',
  target: 'es2023',
  format: 'cjs',
  external: ['electron'],
});
await cp('../ui/dist', 'dist/ui', { recursive: true });
await cp('../../packages/db/migrations', 'dist/migrations', { recursive: true });
await installSqlite(process.argv.includes('--rebuild-sqlite'));
await installKeyring();
