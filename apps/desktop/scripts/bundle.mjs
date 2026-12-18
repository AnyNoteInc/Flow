import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { updateBase } from './installer.mjs';

export async function bundle(outdir, { replayOnly = false, includeReplay = false, updates = '' } = {}) {
  const [versions, launcher, transcript, chat, question] = await Promise.all([
    readFile('../../versions.json', 'utf8'), readFile('../../packages/engine/runtime/launcher.cjs', 'utf8'),
    includeReplay ? readFile('../codex-host/test/fixtures/workflow.json') : undefined,
    includeReplay ? readFile('../codex-host/test/fixtures/chat.json') : undefined,
    includeReplay ? readFile('../codex-host/test/fixtures/question.json') : undefined,
  ]);
  const { codex, n8n, node } = JSON.parse(versions);
  const components = replayOnly ? '' : updateBase(process.env.FLOW_COMPONENTS_BASE_URL);
  const digests = components ? JSON.parse(process.env.FLOW_N8N_DIGESTS || '{}') : {};
  if (Object.entries(digests).some(([key, value]) =>
    !/^(darwin-(arm64|x64)|win32-x64|linux-x64)$/.test(key) || !/^[a-f0-9]{64}$/.test(value))) {
    throw new Error('Invalid n8n component digest');
  }
  await rm(outdir, { recursive: true, force: true });
  await mkdir(outdir, { recursive: true });
  // A sandboxed preload can require Electron, but cannot import local modules.
  await build({
    entryPoints: {
      index: 'src/index.ts', preload: 'src/preload.ts',
      'codex-host': '../codex-host/dist/index.js', 'mcp-gateway': '../mcp-gateway/dist/index.js',
      ...(includeReplay ? { connectors: '../connectors/dist/index.js' } : {}),
    },
    define: {
      CODEX_VERSION: JSON.stringify(codex), QA_REPLAY: JSON.stringify(replayOnly),
      TEST_QUESTION: JSON.stringify(question ? createHash('sha256').update(question).digest('hex') : ''),
      TEST_CHAT: JSON.stringify(chat ? createHash('sha256').update(chat).digest('hex') : ''),
      TEST_TRANSCRIPT: JSON.stringify(transcript ? createHash('sha256').update(transcript).digest('hex') : ''),
      N8N_VERSION: JSON.stringify(n8n), N8N_NODE: JSON.stringify(node), N8N_LAUNCHER: JSON.stringify(launcher),
      N8N_BASE: JSON.stringify(components), N8N_DIGESTS: JSON.stringify(digests),
      QA_ENGINE_ROOT: JSON.stringify(replayOnly && process.env.FLOW_QA_ENGINE === '1' ? resolve('../../packages') : ''),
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
    includeReplay ? cp('../codex-host/test/fixtures/question.json', join(outdir, 'question-replay.json')) : undefined,
    includeReplay ? cp('../codex-host/test/fixtures/chat.json', join(outdir, 'replay.json')) : undefined,
    includeReplay ? cp('../codex-host/test/fixtures/workflow.json', join(outdir, 'workflow-replay.json')) : undefined,
  ]);
}
