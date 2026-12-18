import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { stdioTransport } from '../src/stdio.js';

it('rechecks paths before every app-server spawn, including replaced parents', () => {
  const root = mkdtempSync(join(tmpdir(), 'flow-client-'));
  const home = join(root, 'state', 'codex');
  const profile = join(root, 'state', 'codex-profile');
  const cwd = join(root, 'workspace', 'chat');
  try {
    mkdirSync(home, { recursive: true });
    mkdirSync(join(profile, 'tmp'), { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(home, 'config.toml'), '');
    const args = { cwd, profile, home, binary: process.execPath };
    expect(() => stdioTransport({ ...args, cwd: root })).toThrow();
    rmSync(join(root, 'workspace'), { recursive: true });
    mkdirSync(join(root, 'other', 'chat'), { recursive: true });
    symlinkSync(join(root, 'other'), join(root, 'workspace'), 'junction');
    expect(() => stdioTransport(args)).toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
