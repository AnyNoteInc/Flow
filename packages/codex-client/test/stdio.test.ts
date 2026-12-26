import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { stdioTransport } from '../src/stdio.js';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn }));

async function layout(root: string) {
  const home = join(root, 'state', 'codex');
  const profile = join(root, 'state', 'codex-profile');
  const cwd = join(root, 'workspace', 'chat');
  for (const path of [home, join(profile, 'tmp'), cwd]) await mkdir(path, { recursive: true });
  await writeFile(join(home, 'config.toml'), '');
  const child = Object.assign(new EventEmitter(), { pid: undefined, stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn() });
  spawn.mockReturnValueOnce(child);
  return { child, options: { cwd, profile, home, binary: process.execPath } };
}

it('starts every app-server without plugins, and Computer Use only in the one that asks for it', async () => {
  for (const settings of [undefined, ['-c', 'mcp_servers.cua_repl={}']]) {
    const root = await mkdtemp(join(tmpdir(), 'flow-spawn-'));
    try {
      const { options } = await layout(root);
      stdioTransport({ ...options, settings });
      const args = spawn.mock.lastCall![1] as string[];
      expect(args).toEqual(expect.arrayContaining(['features.plugins=false', 'features.computer_use=false']));
      expect(args.filter(arg => arg.startsWith('mcp_servers.cua_repl='))).toHaveLength(settings ? 1 : 0);
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

it('closes after a spawn error without a pid or close event', async () => {
  const root = await mkdtemp(join(tmpdir(), 'flow-spawn-'));
  try {
    const { child, options } = await layout(root);
    const transport = stdioTransport(options);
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
