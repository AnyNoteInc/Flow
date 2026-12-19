import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { demoOptions } from '../demo.mjs';

test('the demo uses a dedicated replay profile even in a shell configured for a real account', () => {
  const base = {
    PATH: 'test', FLOW_HOME: '/real', FLOW_CODEX_MODE: 'live', FLOW_TEST_SENTRY: '0', FLOW_TEST_ENGINE: '0',
    HOME: '/personal', USERPROFILE: '/personal', GITHUB_TOKEN: 'synthetic', SMTP_PASSWORD: 'synthetic',
    FLOW_GATEWAY_TOKEN: 'synthetic', OPENAI_API_KEY: 'synthetic', CODEX_HOME: '/personal',
    ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--inspect', CSC_LINK: 'test',
  };
  const { args, cwd, env } = demoOptions(base);
  assert.deepEqual(args, ['.']);
  assert.equal(cwd, resolve(import.meta.dirname, '../..'));
  assert.deepEqual(env, {
    PATH: 'test', HOME: env.FLOW_HOME, USERPROFILE: env.FLOW_HOME, FLOW_HOME: resolve(cwd, '../../.flow-dev/home/demo'),
    FLOW_CODEX_MODE: 'replay', FLOW_TEST_SENTRY: '1', FLOW_TEST_ENGINE: '1',
  });
  assert.equal(base.FLOW_CODEX_MODE, 'live');
});

test('communications demo keeps prior decisions and starts a separate profile on --fresh', () => {
  const base = { PATH: 'test', FLOW_HOME: '/real', FLOW_TEST_SENTRY: '1', FLOW_CODEX_MODE: 'live',
    OPENAI_API_KEY: 'synthetic', CODEX_HOME: '/personal', ELECTRON_RUN_AS_NODE: '1' };
  const launch = (fresh = false) => demoOptions(base, { communications: true, fresh });
  const { cwd, env } = launch();
  assert.deepEqual(env, {
    PATH: 'test', HOME: env.FLOW_HOME, USERPROFILE: env.FLOW_HOME, FLOW_HOME: resolve(cwd, '../../.flow-dev/home/comms'),
    FLOW_CODEX_MODE: 'replay', FLOW_TEST_SENTRY: '0', FLOW_TEST_ENGINE: '1',
  });
  assert.deepEqual(launch().env, env);
  const first = launch(true).env, second = launch(true).env;
  assert.notEqual(first.FLOW_HOME, second.FLOW_HOME);
  for (const copy of [first, second]) {
    assert.ok(copy.FLOW_HOME.startsWith(env.FLOW_HOME + '-'));
    assert.deepEqual(copy, { ...env, FLOW_HOME: copy.FLOW_HOME, HOME: copy.FLOW_HOME, USERPROFILE: copy.FLOW_HOME });
  }
});

test('macOS launchers choose the local toolchain, default demo and isolated communications profiles',
  { skip: process.platform !== 'darwin' }, async () => {
    const outer = await mkdtemp(resolve(await realpath(tmpdir()), 'flow-launch-'));
    const root = resolve(outer, 'Учебный Поток');
    const bin = resolve(root, '.flow-dev/toolchain/node_modules/.bin');
    try {
      await mkdir(bin, { recursive: true });
      await Promise.all([
        mkdir(resolve(root, 'node_modules')),
        ...['Поток.command', 'Связь.command'].map(file =>
          copyFile(resolve(import.meta.dirname, '../../../..', file), resolve(root, file))),
        writeFile(resolve(bin, 'node'), '#!/bin/zsh\nexit 89\n', { mode: 0o755 }),
        writeFile(resolve(bin, 'pnpm'), '#!/bin/zsh\nprintf "%s\\n" "$PWD" "$@"\n', { mode: 0o755 }),
      ]);
      const run = (file, args) => promisify(execFile)(resolve(root, file), args, {
        cwd: outer, env: { PATH: '/usr/bin:/bin', HOME: outer, ZDOTDIR: outer }, timeout: 5000,
      });
      for (const [name, args, expected] of [
        ['Поток.command', [], ['demo']],
        ['Связь.command', [], ['demo:comms']],
        ['Связь.command', ['--fresh'], ['demo:comms', '--fresh']],
      ]) {
        const { stdout } = await run(name, args);
        assert.deepEqual(stdout.trim().split('\n'), [root, ...expected]);
      }
      await assert.rejects(run('Связь.command', ['--fresh', '--unknown']), { code: 2 });
    } finally { await rm(outer, { recursive: true, force: true }); }
  });
