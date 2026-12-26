import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { componentsBase } from './installer.mjs';

export async function bundle(outdir, { replayOnly = false, includeReplay = false, release = '', rehearsalCodex = '' } = {}) {
  if (rehearsalCodex && (replayOnly || includeReplay || release)) throw new Error('A company rehearsal is a build of its own');
  const sample = includeReplay ? await import('./mail-rehearsal/fixture.mjs') : undefined;
  const nodePath = resolve('../../packages/engine/.turbo/runtime/', process.platform === 'win32' ? 'node.exe' : 'node');
  // The executable copied into the n8n cache is not its own trust anchor.
  const binary = includeReplay && (!replayOnly || process.env.FLOW_QA_ENGINE === '1') ?
    await readFile(process.execPath).then(bytes => ({ path: nodePath, sha256: createHash('sha256').update(bytes).digest('hex') }),
      () => null) : null;
  const mail = sample && {
    letters: sample.letters.map(letter => ({ id: letter.id, data: sample.wire(letter) })),
    lesson: sample.lesson,
    turns: sample.transcript.turns.map(({ input, answer }) => ({
      hash: createHash('sha256').update(input).digest('hex'), answer,
    })),
  };
  const fixtures = [
    ['TEST_TRANSCRIPT', 'workflow', 'workflow-replay.json'],
    ['TEST_CHAT', 'chat', 'replay.json'],
    ['TEST_QUESTION', 'question', 'question-replay.json'],
    ['TEST_WATCH', 'watch', 'watch-replay.json'],
  ];
  const [versions, launcher, recordings] = await Promise.all([
    readFile('../../versions.json', 'utf8'), readFile('../../packages/engine/runtime/launcher.cjs', 'utf8'),
    Promise.all(fixtures.map(async ([name, file, output]) => {
      let data = includeReplay ? await readFile('../codex-host/test/fixtures/' + file + '.json') : undefined;
      if (file === 'workflow' && data && sample) {
        const fixture = JSON.parse(data);
        const comms = JSON.parse(await readFile('../codex-host/test/fixtures/comms.json', 'utf8'));
        for (const { input, analysis } of comms) {
          fixture.turns.push({ input: JSON.stringify(input), duration: 40,
            answer: JSON.stringify({ report: JSON.stringify(analysis) }) });
        }
        for (const { input, answer, duration } of sample.transcript.turns) {
          fixture.turns.push({ input, duration, answer: JSON.stringify({ report: answer }) });
        }
        data = Buffer.from(JSON.stringify(fixture));
      }
      return { name, output, data, digest: JSON.stringify(data ? createHash('sha256').update(data).digest('hex') : '') };
    })),
  ]);

  const { codex, n8n, node, tdlib } = JSON.parse(versions);
  const { version } = JSON.parse(await readFile('package.json', 'utf8'));
  if (binary && process.versions.node.split('.')[0] !== node) throw new Error('Use the pinned Node major');
  const components = replayOnly ? '' : componentsBase(process.env.FLOW_COMPONENTS_BASE_URL);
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
      // S6-17.2: the company connectors process ships in every build; recordings only in the test one.
      'company-connectors': '../connectors/dist/company.js',
      // S6-17.5: one process per mail or messenger connection.
      'company-channel': '../connectors/dist/channel.js',
      ...(includeReplay ? { connectors: '../connectors/dist/index.js' } : {}),
    },
    define: {
      QA_MAIL: JSON.stringify(mail ?? null), CODEX_VERSION: JSON.stringify(codex), QA_REPLAY: JSON.stringify(replayOnly),
      ...Object.fromEntries(recordings.map(({ name, digest }) => [name, digest])),
      N8N_VERSION: JSON.stringify(n8n), N8N_NODE: JSON.stringify(node), N8N_LAUNCHER: JSON.stringify(launcher),
      N8N_BASE: JSON.stringify(components), N8N_DIGESTS: JSON.stringify(digests),
      QA_PEER_NODE: JSON.stringify(binary),
      QA_ENGINE_ROOT: JSON.stringify(rehearsalCodex || replayOnly && process.env.FLOW_QA_ENGINE === '1' ? resolve('../../packages') : ''),
      // S6-17.7: only e2e/support/company-package.mjs names a script here; verify-release.mjs refuses it in a release.
      QA_COMPANY: JSON.stringify(rehearsalCodex),
      // S8-01: the number a pilot build compares with the releases on GitHub; empty in a build made by hand.
      APP_BUILD: JSON.stringify(release),
      TDLIB_VERSION: JSON.stringify(tdlib), APP_VERSION: JSON.stringify(version), QA_TRAINING: JSON.stringify(includeReplay),
    },
    outdir,
    outExtension: { '.js': '.cjs' },
    bundle: true,
    platform: 'node',
    target: 'es2023',
    format: 'cjs',
    external: ['electron'],
    alias: { 'node-gyp-build': resolve('scripts/tdl-addon.cjs') },
  });
  await Promise.all([
    cp('../ui/dist', join(outdir, 'ui'), { recursive: true }),
    cp('resources/tray', join(outdir, 'tray'), { recursive: true }),
    cp('../../packages/db/migrations', join(outdir, 'migrations'), { recursive: true }),
    ...recordings.map(({ data, output }) => data && writeFile(join(outdir, output), data)),
  ]);
}
