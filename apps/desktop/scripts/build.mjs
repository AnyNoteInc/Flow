import { installKeyring } from './keyring.mjs';
import { installSqlite } from './sqlite.mjs';
import { cp, rm, readFile } from 'node:fs/promises';
import { build } from 'esbuild';

// A sandboxed preload can require Electron, but cannot import local modules.
await rm('dist', { recursive: true, force: true });
await build({
  entryPoints: {
    index: 'src/index.ts', preload: 'src/preload.ts',
    'codex-host': '../codex-host/dist/index.js', 'mcp-gateway': '../mcp-gateway/dist/index.js',
  },
  define: { CODEX_VERSION: JSON.stringify(JSON.parse(await readFile('../../versions.json', 'utf8')).codex) },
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
if (!process.argv.includes('--rebuild-sqlite')) {
  await cp('../codex-host/test/fixtures/chat.json', 'dist/replay.json');
}
