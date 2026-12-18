import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { replayProfiles } from './verification';

const fromPath = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ session: { fromPath }, BrowserWindow: vi.fn() }));
const profile = () => ({
  setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn(), setDevicePermissionHandler: vi.fn(),
  on: vi.fn(), webRequest: { onBeforeRequest: vi.fn() }, protocol: { handle: vi.fn(), unhandle: vi.fn() },
  closeAllConnections: vi.fn(async () => {}), clearStorageData: vi.fn(async () => {}), flushStorageData: vi.fn(),
});
let home: string;
let root: string;
beforeEach(async () => {
  fromPath.mockReset();
  home = await mkdtemp(join(tmpdir(), 'flow-browser-close-'));
  root = join(home, 'state/browser');
  await mkdir(root, { recursive: true });
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

it('retries failed initialization, shares one profile and removes its private folder on close', async () => {
  const session = profile();
  fromPath.mockImplementationOnce(() => { throw new Error('Setup failed'); }).mockReturnValue(session);
  const manager = replayProfiles(home);
  await expect(manager.acquire()).rejects.toThrow('Setup failed');
  expect(await readdir(root)).toHaveLength(0);
  expect(await Promise.all([manager.acquire(), manager.acquire()])).toEqual([session, session]);
  expect(fromPath).toHaveBeenCalledTimes(2);
  expect(await readdir(root)).toHaveLength(1);
  await manager.close();
  await manager.close();
  expect(session.protocol.unhandle).toHaveBeenCalledWith('flow');
  expect(session.closeAllConnections).toHaveBeenCalledOnce();
  expect(session.clearStorageData).toHaveBeenCalledOnce();
  expect(await readdir(root)).toHaveLength(0);
  await expect(manager.acquire()).rejects.toThrow('closed');
});

it('refuses to delete a replacement directory at the old browser path', async () => {
  fromPath.mockReturnValue(profile());
  const manager = replayProfiles(home);
  await manager.acquire();
  const path = fromPath.mock.calls[0]![0] as string;
  await rename(path, path + '-moved');
  await mkdir(path);
  await writeFile(join(path, 'unrelated'), 'preserved');
  await expect(manager.close()).rejects.toThrow('Replaced browser profile');
  expect(await readdir(path)).toEqual(['unrelated']);
});
