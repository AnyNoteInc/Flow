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

test('the macOS launcher chooses the local toolchain and starts the demo',
  { skip: process.platform !== 'darwin' }, async () => {
    const outer = await mkdtemp(resolve(await realpath(tmpdir()), 'flow-launch-'));
    const root = resolve(outer, 'Учебный Поток');
    const bin = resolve(root, '.flow-dev/toolchain/node_modules/.bin');
    try {
      await mkdir(bin, { recursive: true });
      await Promise.all([
        mkdir(resolve(root, 'node_modules')),
        copyFile(resolve(import.meta.dirname, '../../../..', 'Поток.command'), resolve(root, 'Поток.command')),
        writeFile(resolve(bin, 'node'), '#!/bin/zsh\nexit 89\n', { mode: 0o755 }),
        writeFile(resolve(bin, 'pnpm'), '#!/bin/zsh\nprintf "%s\\n" "$PWD" "$@"\n', { mode: 0o755 }),
      ]);
      const { stdout } = await promisify(execFile)(resolve(root, 'Поток.command'), {
        cwd: outer, env: { PATH: '/usr/bin:/bin', HOME: outer, ZDOTDIR: outer }, timeout: 5000,
      });
      assert.deepEqual(stdout.trim().split('\n'), [root, 'demo']);
    } finally { await rm(outer, { recursive: true, force: true }); }
  });
