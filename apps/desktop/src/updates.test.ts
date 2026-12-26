import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { currentBuild, newer, newestRelease, readTag, releasesRepository, updateService, type UpdateOptions } from './updates';

const bytes = Buffer.from('a new installer');
const sha256 = createHash('sha256').update(bytes).digest('hex');
const site = 'https://github.com/' + releasesRepository + '/releases/download/';
const published = '2026-12-26T09:00:00Z';
function release(tag: string, over: Record<string, unknown> = {}, asset: Record<string, unknown> = {}) {
  const version = /\d+\.\d+\.\d+/.exec(tag)![0];
  const name = 'Flow-' + version + (tag.startsWith('pilot') ? '-pilot' : '-mac') + '-arm64.dmg';
  return { tag_name: tag, draft: false, prerelease: tag.startsWith('pilot'), published_at: published, body: '**Что нового**', author: { login: 'x' },
    assets: [{ name, size: bytes.length, state: 'uploaded', digest: 'sha256:' + sha256, browser_download_url: site + tag + '/' + name, ...asset }], ...over };
}

let folder: string;
beforeEach(async () => { folder = join(await mkdtemp(join(tmpdir(), 'flow-updates-')), 'updates'); });
afterEach(async () => { vi.useRealTimers(); await rm(join(folder, '..'), { recursive: true, force: true }); });

function service(list: unknown[], over: Partial<UpdateOptions> = {}, file: () => Response = () => new Response(bytes)) {
  const settings: ReturnType<UpdateOptions['settings']> = { check: true, download: false };
  const requests: string[] = [];
  const network = vi.fn(async (input: string) => {
    requests.push(input);
    return input.startsWith('https://api.github.com/') ? Response.json(list) : file();
  });
  const spies = { changed: vi.fn(), found: vi.fn(), log: vi.fn(), install: vi.fn(async () => {}), openPage: vi.fn(async () => {}) };
  const updates = updateService({ version: '0.1.0', build: '3', platform: 'darwin', arch: 'arm64', folder, settings: () => settings,
    network: network as unknown as typeof fetch, ...spies, ...over });
  const call = async (name: 'status' | 'check' | 'download' | 'cancel') => updates.handlers[`updates.${name}`]!();
  const settled = () => vi.waitFor(async () => { const value = await call('status'); expect(['idle', 'ready']).toContain(value.state); return value; });
  return { updates, call, settled, settings, requests, network, ...spies };
}

it('orders pilot builds by number and puts a release after every pilot of its version', () => {
  const [third, fourth, tenth, full, next] = ['pilot-v0.1.0-3', 'pilot-v0.1.0-4', 'pilot-v0.1.0-10', 'v0.1.0', 'pilot-v0.2.0-1'].map(tag => readTag(tag)!);
  expect(newer(fourth!, third!)).toBe(true);
  expect(newer(tenth!, fourth!)).toBe(true);
  expect(newer(full!, tenth!)).toBe(true);
  expect(newer(next!, full!)).toBe(true);
  expect(newer(third!, third!)).toBe(false);
  // A build made by hand has no number: only a later version is new to it.
  expect(newer(tenth!, currentBuild('0.1.0', ''))).toBe(false);
  expect(newer(next!, currentBuild('0.1.0', ''))).toBe(true);
  for (const tag of ['v0.1', 'v0.1.0-4', 'pilot-v0.1.0', 'pilot-v0.1.0-0', 'latest', 'v0.1.0/../../x']) expect(readTag(tag)).toBeUndefined();
});

it('takes the newest published release of the channel, and an installer only when GitHub vouches for it', () => {
  const list = [release('pilot-v0.1.0-2'), release('pilot-v0.1.0-5', { draft: true }), release('pilot-v0.1.0-4'), release('v0.0.9'), { ...release('v9.9.9'), tag_name: 'nightly' }];
  expect(newestRelease(list, 'pilot', 'darwin', 'arm64')).toMatchObject({ version: '0.1.0', build: 4, asset: { size: bytes.length, sha256 } });
  expect(newestRelease(list, 'stable', 'darwin', 'arm64')).toMatchObject({ version: '0.0.9', build: null });
  expect(newestRelease(list, 'pilot', 'darwin', 'x64')?.asset).toBeUndefined();
  expect(newestRelease(list, 'pilot', 'win32', 'arm64')?.asset).toBeUndefined();
  for (const wrong of [{ digest: null }, { digest: 'md5:1' }, { state: 'new' }, { size: 0 }, { browser_download_url: 'https://example.org/Flow-0.1.0-pilot-arm64.dmg' }])
    expect(newestRelease([release('pilot-v0.1.0-4', {}, wrong)], 'pilot', 'darwin', 'arm64'), JSON.stringify(wrong)).not.toHaveProperty('asset');
  expect(() => newestRelease({ message: 'Not Found' }, 'pilot', 'darwin', 'arm64')).toThrow();
});

it('finds, downloads and checks a new version, then installs exactly that file', async () => {
  const { call, settled, requests, install, found, updates } = service([release('pilot-v0.1.0-4')]);
  expect(await call('status')).toMatchObject({ version: '0.1.0', build: 3, configured: true, state: 'idle' });
  expect(await call('check')).toMatchObject({ state: 'idle', latest: { version: '0.1.0', build: 4, notes: '**Что нового**', size: bytes.length } });
  expect(await readdir(folder).catch(() => [])).toEqual([]);
  await expect(updates.handlers['updates.install']!()).rejects.toThrow();
  expect(await call('download')).toMatchObject({ state: 'downloading' });
  expect(await settled()).toMatchObject({ state: 'ready' });
  expect(await readFile(join(folder, 'pilot-v0.1.0-4.dmg'))).toEqual(bytes);
  await updates.handlers['updates.install']!();
  expect(install).toHaveBeenCalledWith(join(folder, 'pilot-v0.1.0-4.dmg'), { version: '0.1.0', build: 4 });
  expect(found).toHaveBeenCalledTimes(1);
  expect(requests).toEqual(['https://api.github.com/repos/' + releasesRepository + '/releases?per_page=30', site + 'pilot-v0.1.0-4/Flow-0.1.0-pilot-arm64.dmg']);
});

it('refuses a file that differs from the digest, on arrival and right before the installation', async () => {
  const other = service([release('pilot-v0.1.0-4')], {}, () => new Response(Buffer.from('another installe')));
  await other.call('check');
  await other.call('download');
  expect(await other.settled()).toMatchObject({ state: 'idle', failure: 'damaged' });
  expect(await readdir(folder)).toEqual([]);

  const { call, settled, updates, install } = service([release('pilot-v0.1.0-4')]);
  await call('check');
  await call('download');
  await settled();
  await writeFile(join(folder, 'pilot-v0.1.0-4.dmg'), 'replaced later!');
  await expect(updates.handlers['updates.install']!()).rejects.toThrow();
  expect(install).not.toHaveBeenCalled();
  expect(await call('status')).toMatchObject({ state: 'idle', failure: 'damaged' });
});

it('looks by itself after the start and every six hours, and only when allowed', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
  const { updates, network, settings, call } = service([]);
  updates.start();
  await vi.advanceTimersByTimeAsync(21_000);
  expect(network).toHaveBeenCalledTimes(1);
  // The check also looks into the folder, which takes real time.
  await vi.waitFor(async () => expect(await call('status')).toMatchObject({ state: 'idle' }));
  await vi.advanceTimersByTimeAsync(6 * 3_600_000);
  expect(network).toHaveBeenCalledTimes(2);
  settings.check = false;
  await vi.advanceTimersByTimeAsync(12 * 3_600_000);
  expect(network).toHaveBeenCalledTimes(2);
  await updates.close();
});

it('downloads by itself when asked to, keeps the file after a restart and drops earlier ones', async () => {
  const first = service([release('pilot-v0.1.0-4')]);
  first.settings.download = true;
  await first.call('check');
  expect(await first.settled()).toMatchObject({ state: 'ready' });
  await writeFile(join(folder, 'pilot-v0.1.0-3.dmg'), 'old');
  const again = service([release('pilot-v0.1.0-4')]);
  expect(await again.call('check')).toMatchObject({ state: 'ready' });
  expect(again.requests).toHaveLength(1);
  const later = service([release('pilot-v0.1.0-5')], { build: '4' });
  expect(await later.call('check')).toMatchObject({ state: 'idle', latest: { build: 5 } });
  expect(await readdir(folder)).toEqual([]);
});

it('removes the installer once its version runs, with and without an answer of GitHub', async () => {
  const names = ['pilot-v0.1.0-4.dmg', 'pilot-v0.1.0-5.dmg.part', 'pilot-v0.1.0-6.dmg'];
  await mkdir(folder);
  for (const name of names) await writeFile(join(folder, name), 'installer');
  const offline = service([], { build: '4' });
  offline.settings.check = false;
  offline.updates.start();
  // A newer one may still be installed.
  await vi.waitFor(async () => expect(await readdir(folder)).toEqual(['pilot-v0.1.0-6.dmg']));
  expect(offline.network).not.toHaveBeenCalled();
  await offline.updates.close();
  expect(await service([release('pilot-v0.1.0-4')], { build: '4' }).call('check')).not.toHaveProperty('latest');
  expect(await readdir(folder)).toEqual([]);
});

it('looks for the kind of version that runs until the person chooses', async () => {
  const list = [release('pilot-v0.2.0-1'), release('v0.1.1')];
  expect(await service(list).call('check')).toMatchObject({ channel: 'pilot', latest: { version: '0.2.0' } });
  const full = service(list, { build: '' });
  expect(await full.call('check')).toMatchObject({ channel: 'stable', latest: { version: '0.1.1' } });
  expect(full.updates.available()).toBe('0.1.1');
  full.settings.channel = 'pilot';
  await full.updates.configured({ updateChannel: 'pilot' });
  expect(await full.call('status')).toMatchObject({ channel: 'pilot', latest: { version: '0.2.0', build: 1 } });
  expect(full.updates.available()).toBe('0.2.0 · сборка 1');
});

it('names the disk when the file cannot be written, and the network when it breaks off', async () => {
  await writeFile(folder, 'not a folder');
  const blocked = service([release('pilot-v0.1.0-4')]);
  await blocked.call('check');
  await blocked.call('download');
  expect(await blocked.settled()).toMatchObject({ state: 'idle', failure: 'disk' });
  await rm(folder);
  await mkdir(folder, { mode: 0o500 });
  await blocked.call('download');
  expect(await blocked.settled()).toMatchObject({ state: 'idle', failure: 'disk' });
  await chmod(folder, 0o700);
  const broken = service([release('pilot-v0.1.0-4')], {}, () => new Response(new ReadableStream({ start(controller) { controller.error(new TypeError('terminated')); } })));
  await broken.call('check');
  await broken.call('download');
  expect(await broken.settled()).toMatchObject({ state: 'idle', failure: 'offline' });
  expect(await readdir(folder)).toEqual([]);
});

it('says why there is no answer, and asks nothing in a test profile', async () => {
  const reply = async (response: () => Response | Promise<Response>) => {
    const { call } = service([], { network: (async () => response()) as unknown as typeof fetch });
    return (await call('check')).failure;
  };
  expect(await reply(() => new Response('{}', { status: 404 }))).toBe('access');
  expect(await reply(() => new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }))).toBe('limit');
  expect(await reply(() => new Response('<html>'))).toBe('answer');
  expect(await reply(() => Promise.reject(new TypeError('Failed to fetch')))).toBe('offline');
  const isolated = service([], { network: undefined });
  expect(await isolated.call('status')).toMatchObject({ configured: false });
  await expect(isolated.call('check')).rejects.toThrow();
});

it('drops a release of the channel the person left, and stops its download', async () => {
  let finish = () => {};
  const slow = () => new Response(new ReadableStream({ start(controller) { finish = () => { try { controller.enqueue(bytes); controller.close(); } catch { /* Cancelled. */ } }; } }));
  const { call, settings, updates } = service([release('pilot-v0.1.0-4')], {}, slow);
  await call('check');
  await call('download');
  settings.channel = 'stable';
  settings.check = false;
  await updates.configured({ updateChannel: 'stable' });
  finish();
  const after = await call('status');
  expect(after).toMatchObject({ channel: 'stable', state: 'idle' });
  expect(after.latest).toBeUndefined();
  expect(await readdir(folder).catch(() => [])).toEqual([]);
});
