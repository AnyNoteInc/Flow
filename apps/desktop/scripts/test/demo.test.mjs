import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { demoOptions } from '../demo.mjs';

test('the demo uses a dedicated replay profile even in a shell configured for a real account', () => {
  const base = {
    PATH: 'test', FLOW_HOME: '/real', FLOW_CODEX_MODE: 'live', FLOW_TEST_SENTRY: '0', FLOW_TEST_ENGINE: '0',
    FLOW_GATEWAY_TOKEN: 'synthetic', OPENAI_API_KEY: 'synthetic', CODEX_HOME: '/personal',
    ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--inspect', CSC_LINK: 'test',
  };
  const { args, cwd, env } = demoOptions(base);
  assert.deepEqual(args, ['.']);
  assert.equal(cwd, resolve(import.meta.dirname, '../..'));
  assert.deepEqual(env, {
    PATH: 'test', FLOW_HOME: resolve(cwd, '../../.flow-dev/home/demo'),
    FLOW_CODEX_MODE: 'replay', FLOW_TEST_SENTRY: '1', FLOW_TEST_ENGINE: '1',
  });
  assert.equal(base.FLOW_CODEX_MODE, 'live');
});
