import { cp, mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { build } from 'esbuild';

export async function bundle(outdir, { replayOnly = false, includeReplay = false, updates = '' } = {}) {
  const { codex } = JSON.parse(await readFile('../../versions.json', 'utf8'));
  await rm(outdir, { recursive: true, force: true });
  await mkdir(outdir, { recursive: true });
  // A sandboxed preload can require Electron, but cannot import local modules.
  await build({
    entryPoints: {
      index: 'src/index.ts', preload: 'src/preload.ts',
      'codex-host': '../codex-host/dist/index.js', 'mcp-gateway': '../mcp-gateway/dist/index.js',
    },
    define: {
      CODEX_VERSION: JSON.stringify(codex), QA_REPLAY: JSON.stringify(replayOnly),
      UPDATE_BASE_URL: JSON.stringify(updates),
    },
    outdir,
    outExtension: { '.js': '.cjs' },
    bundle: true,
    platform: 'node',
    target: 'es2023',
    format: 'cjs',
    external: ['electron'],
  });
  await Promise.all([
    cp('../ui/dist', join(outdir, 'ui'), { recursive: true }),
    cp('../../packages/db/migrations', join(outdir, 'migrations'), { recursive: true }),
    includeReplay ? cp('../codex-host/test/fixtures/chat.json', join(outdir, 'replay.json')) : undefined,
  ]);
}
