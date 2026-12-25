import { expect, it } from 'vitest';
import type { ComputerUseStatus } from '@flow/shared';
import { assessComputerUse, type Input } from './readiness';

const account = { method: 'chatgpt' as const, available: true, online: true };
const plugin = { installed: true, enabled: true, mcpReady: true, blocked: false };
const ready: Input = { account, platform: 'darwin', catalog: true, plugin, accessibility: true, screenRecording: true };
const missing = { installed: false, enabled: false, mcpReady: false, blocked: false };

it.each<[Partial<Input>, ComputerUseStatus['reason'], boolean]>([
  [{}, 'ready', false],
  [{ account: { ...account, online: false } }, 'offline', false],
  [{ account: { ...account, method: null, available: false } }, 'signedOut', false],
  [{ account: { ...account, mode: 'smoke' } }, 'smoke', false],
  [{ account: { ...account, method: 'apiKey' } }, 'apiKey', false],
  [{ account: { ...account, provider: 'internal' } }, 'provider', false],
  [{ platform: 'linux' }, 'unsupported', false],
  [{ platform: 'win32', accessibility: false, screenRecording: false }, 'ready', false],
  [{ plugin: undefined }, 'unknown', false],
  [{ plugin: missing, catalog: false }, 'catalog', false],
  [{ plugin: missing }, 'missing', true],
  [{ plugin: { ...plugin, enabled: false } }, 'disabled', true],
  [{ plugin: { ...plugin, blocked: true } }, 'blocked', false],
  [{ plugin: { ...plugin, mcpReady: false } }, 'server', true],
  [{ plugin: { ...plugin, mcpReady: false, serverDisabled: true } }, 'serverDisabled', false],
  [{ accessibility: false }, 'permissions', false],
  [{ screenRecording: false }, 'permissions', false],
])('assesses platform, account, plugin and OS independently (%#)', (patch, reason, canInstall) => {
  expect(assessComputerUse({ ...ready, ...patch })).toMatchObject({ reason, canInstall });
});
