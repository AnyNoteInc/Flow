import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { stdioTransport } from '../src/stdio.js';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn }));

it('closes after a spawn error without a pid or close event', async () => {
  const root = await mkdtemp(join(tmpdir(), 'flow-spawn-'));
  const home = join(root, 'state', 'codex');
  const profile = join(root, 'state', 'codex-profile');
  const cwd = join(root, 'workspace', 'chat');
  try {
    for (const path of [home, join(profile, 'tmp'), cwd]) await mkdir(path, { recursive: true });
    await writeFile(join(home, 'config.toml'), '');
    const child = Object.assign(new EventEmitter(), { pid: undefined, stdin: new PassThrough(), stdout: new PassThrough(),
      kill: vi.fn() });
    spawn.mockReturnValueOnce(child);
    const transport = stdioTransport({ cwd, profile, home, binary: process.execPath });
    const closed = vi.fn();
    transport.start(vi.fn(), closed);
    const waiting = transport.close();
    child.emit('error', Object.assign(new Error('Failed'), { code: 'EACCES' }));
    await waiting;
    await transport.close();
    expect(closed).toHaveBeenCalledOnce();
    expect(child.kill).not.toHaveBeenCalled();
  } finally { await rm(root, { recursive: true, force: true }); }
}, 2000);
