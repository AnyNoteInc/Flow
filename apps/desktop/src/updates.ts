import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeStream } from 'node:stream/web';
import { githubReleases, releaseName, updateNotes, type UpdateFailure, type UpdatesStatus } from '@flow/shared';
import type { Handlers } from './gateway';

// S8-01: new versions come from the GitHub releases of this repository. The renderer chooses whether to
// look and which kind of release counts, never an address, a path or a file name.
export const releasesRepository = 'AnyNoteInc/Flow';
export interface Origin { api: string; site: string; /** Where GitHub keeps the files it redirects to. */ files: string[] }
const github: Origin = { api: 'https://api.github.com', site: 'https://github.com',
  files: ['https://objects.githubusercontent.com', 'https://release-assets.githubusercontent.com'] };

const everyHours = 6;
const firstCheck = 20_000;
const answerTime = 20_000;
const stalled = 60_000;
const maxAsset = 2 ** 31;

/** A signed release has no number of its own and comes after every pilot build of the same version. */
const released = Number.MAX_SAFE_INTEGER;
export type Build = [major: number, minor: number, patch: number, build: number];
export interface Release {
  tag: string; order: Build; version: string; build: number | null; published: string; notes: string;
  /** `file` is its name here: builds of one version have installers of one name on GitHub. */
  asset?: { file: string; url: string; size: number; sha256: string };
}

const versionOf = (text: string) => /^(\d{1,5})\.(\d{1,5})\.(\d{1,5})$/.exec(text)?.slice(1).map(Number);
/** `pilot-v0.1.0-4` is build 4 of a pilot; `v0.1.0` is a release. */
export function readTag(tag: string): Build | undefined {
  const match = /^(?:pilot-v(\d+\.\d+\.\d+)-([1-9]\d{0,6})|v(\d+\.\d+\.\d+))$/.exec(tag);
  const version = versionOf(match?.[1] ?? match?.[3] ?? '');
  return version && [version[0]!, version[1]!, version[2]!, match?.[2] ? Number(match[2]) : released];
}
export function newer(a: Build, b: Build) {
  const index = a.findIndex((part, i) => part !== b[i]);
  return index >= 0 && a[index]! > b[index]!;
}
/** What is running now. A build made on a person's own computer has no number: only a later version is new to it. */
export function currentBuild(version: string, build: string): Build {
  const numbers = versionOf(version) ?? [0, 0, 0];
  return [numbers[0]!, numbers[1]!, numbers[2]!, /^[1-9]\d{0,6}$/.test(build) ? Number(build) : released];
}

/** The newest release of the channel, with the installer of this computer when there is one to trust. */
export function newestRelease(value: unknown, channel: UpdatesStatus['channel'], platform: string, arch: string,
  origin: Pick<Origin, 'site'> = github): Release | undefined {
  let best: Release | undefined;
  for (const item of githubReleases.parse(value)) {
    const order = readTag(item.tag_name);
    if (!order || item.draft || !item.published_at || (channel === 'stable' && item.prerelease)) continue;
    if (best && !newer(order, best.order)) continue;
    const version = order.slice(0, 3).join('.');
    const name = 'Flow-' + version + (order[3] === released ? '-mac-' : '-pilot-') + arch + '.dmg';
    const url = [origin.site, releasesRepository, 'releases/download', item.tag_name, name].join('/');
    const file = platform === 'darwin' ? item.assets.find(asset => asset.name === name) : undefined;
    const sha256 = /^sha256:([a-f0-9]{64})$/.exec(file?.digest ?? '')?.[1];
    best = { tag: item.tag_name, order, version, build: order[3] === released ? null : order[3], published: item.published_at,
      notes: (item.body ?? '').slice(0, updateNotes),
      ...(file && sha256 && file.state === 'uploaded' && file.size > 0 && file.size < maxAsset && file.browser_download_url === url &&
        { asset: { file: item.tag_name + '.dmg', url, size: file.size, sha256 } }) };
  }
  return best;
}

class UpdateError extends Error {
  constructor(readonly reason: UpdateFailure) { super('Обновление недоступно: ' + reason); }
}

/** Only GitHub itself, whatever an answer or a redirect says. No cookies, no cache, no name of the person. */
export function updateNetwork(session: Electron.Session, origin: Origin = github): typeof fetch {
  const allowed = [origin.api, origin.site, ...origin.files].map(address => new URL(address).origin);
  session.setUserAgent('flow-updates');
  session.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
  session.webRequest.onBeforeRequest(({ url }, reply) => {
    let cancel = true;
    try { const { origin: target, username, password } = new URL(url); cancel = !!username || !!password || !allowed.includes(target); } catch { /* Not an address. */ }
    reply({ cancel });
  });
  return (input, init) => session.fetch(input as string, { ...init, credentials: 'omit' });
}

/** Undefined for a file that cannot be read. */
async function fingerprint(path: string) {
  const digest = createHash('sha256');
  try { for await (const chunk of createReadStream(path)) digest.update(chunk); } catch { return undefined; }
  return digest.digest('hex');
}
const disk = <T>(work: Promise<T>) => work.catch(() => { throw new UpdateError('disk'); });

export interface UpdateOptions {
  version: string; build: string; platform?: string; arch?: string;
  /** Undefined in development and in every test profile: nothing is asked and nothing is offered. */
  network?: typeof fetch;
  origin?: Origin;
  /** ~/.flow/state/updates */
  folder: string;
  /** Without a chosen channel a pilot build looks for pilot builds and any other one for releases. */
  settings: () => { channel?: UpdatesStatus['channel']; check: boolean; download: boolean };
  changed: (status: UpdatesStatus) => void;
  found: () => void;
  log: (event: 'update.found' | 'update.ready' | 'update.failed', message: string, data?: Record<string, string>) => void;
  /** Asks the person, opens the installer and closes the application. */
  install: (path: string, release: { version: string; build: number | null }) => Promise<void>;
  openPage: (url: string) => Promise<void>;
}

export function updateService(options: UpdateOptions) {
  const { network, origin = github, folder } = options;
  const running = currentBuild(options.version, options.build);
  let state: UpdatesStatus['state'] = 'idle';
  let release: Release | undefined;
  let failure: UpdateFailure | undefined;
  let checkedAt: string | undefined;
  let received = 0;
  let announced = '';
  let check: Promise<void> | undefined;
  let loading: { abort: AbortController; done: Promise<void> } | undefined;
  let timers: NodeJS.Timeout[] = [];
  let closed = false;

  const channelNow = () => options.settings().channel ?? (running[3] === released ? 'stable' : 'pilot');
  const status = (): UpdatesStatus => {
    return {
      version: options.version, build: running[3] === released ? null : running[3], channel: channelNow(), configured: !!network, state,
      ...(checkedAt && { checkedAt }), ...(failure && { failure }),
      ...(release && { latest: { version: release.version, build: release.build, published: release.published, notes: release.notes,
        ...(release.asset && { size: release.asset.size }) } }),
      ...(state === 'downloading' && release?.asset && { progress: Math.min(1, received / release.asset.size) }),
    };
  };
  const changed = () => { if (!closed) options.changed(status()); };
  const fail = (error: unknown) => {
    failure = error instanceof UpdateError ? error.reason : 'offline';
    options.log('update.failed', 'Обновление не получено', { reason: failure });
  };
  const file = (name: string) => join(folder, name);

  async function ask(channel: UpdatesStatus['channel']) {
    const response = await network!(origin.api + '/repos/' + releasesRepository + '/releases?per_page=30', {
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }, signal: AbortSignal.timeout(answerTime),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new UpdateError([403, 429].includes(response.status) && response.headers.get('x-ratelimit-remaining') === '0' ? 'limit' :
        [401, 403, 404].includes(response.status) ? 'access' : 'offline');
    }
    const text = await response.text();
    if (text.length > 4_000_000) throw new UpdateError('answer');
    try { return newestRelease(JSON.parse(text), channel, options.platform ?? process.platform, options.arch ?? process.arch, origin); }
    catch { throw new UpdateError('answer'); }
  }

  /** The installer of an earlier version, and one whose download broke off, only take space. */
  async function tidy(keep: (name: string) => boolean = () => false) {
    const names = await readdir(folder).catch(() => []);
    await disk(Promise.all(names.filter(name => !keep(name)).map(name => rm(file(name), { force: true, recursive: true }))));
  }

  function runCheck() {
    check ??= (async () => {
      const channel = channelNow();
      if (state === 'idle') state = 'checking';
      failure = undefined;
      changed();
      try {
        const found = await ask(channel);
        // A release of the channel the person has just left does not count.
        if (closed || channel !== channelNow()) return;
        checkedAt = new Date().toISOString();
        const next = found && newer(found.order, running) ? found : undefined;
        if (next?.tag !== release?.tag) {
          await stop();
          release = next;
          state = 'idle';
          if (next?.asset && await lstat(file(next.asset.file)).then(entry => entry.isFile() && entry.size === next.asset!.size, () => false) &&
              await fingerprint(file(next.asset.file)) === next.asset.sha256) state = 'ready';
          else await tidy();
        } else {
          release = next;
          if (!next) await tidy();
        }
        if (next && announced !== next.tag) {
          announced = next.tag;
          options.log('update.found', 'Найдена новая версия', { version: next.version, build: String(next.build ?? '') });
          options.found();
        }
      } catch (error) { if (!closed) fail(error); }
      finally {
        if (state === 'checking') state = 'idle';
        check = undefined;
        changed();
      }
    })();
    return check;
  }

  async function receive(target: NonNullable<Release['asset']>, abort: AbortController) {
    await disk(mkdir(folder, { recursive: true, mode: 0o700 }));
    if (!(await disk(lstat(folder))).isDirectory()) throw new UpdateError('disk');
    await tidy();
    const { bavail, bsize } = await disk(statfs(folder));
    if (bavail * bsize < target.size * 1.2) throw new UpdateError('disk');
    const response = await network!(target.url, { signal: abort.signal });
    if (!response.ok || !response.body) throw new UpdateError(response.status === 404 ? 'access' : 'offline');
    const partial = file(target.file + '.part');
    const output = await disk(open(partial, 'wx', 0o600));
    let patience: NodeJS.Timeout | undefined;
    const waitForMore = () => { clearTimeout(patience); patience = setTimeout(() => abort.abort(new UpdateError('offline')), stalled); };
    try {
      const digest = createHash('sha256');
      let shown = 0;
      waitForMore();
      for await (const chunk of Readable.fromWeb(response.body as NodeStream, { signal: abort.signal }) as AsyncIterable<Uint8Array>) {
        waitForMore();
        received += chunk.length;
        if (received > target.size) throw new UpdateError('damaged');
        digest.update(chunk);
        await disk(output.writeFile(chunk));
        if (Date.now() - shown > 400) { shown = Date.now(); changed(); }
      }
      if (received !== target.size || digest.digest('hex') !== target.sha256) throw new UpdateError('damaged');
      await disk(output.sync());
    } finally { clearTimeout(patience); await output.close(); }
    await disk(rename(partial, file(target.file)));
  }

  function download() {
    const target = release?.asset;
    if (!network || !target || state === 'ready' || loading) return;
    const abort = new AbortController();
    received = 0;
    failure = undefined;
    state = 'downloading';
    const done = receive(target, abort).then(() => {
      state = 'ready';
      options.log('update.ready', 'Новая версия скачана и проверена');
    }, async error => {
      state = 'idle';
      if (!abort.signal.aborted || abort.signal.reason instanceof UpdateError) fail(abort.signal.aborted ? abort.signal.reason : error);
      await rm(file(target.file + '.part'), { force: true }).catch(() => {});
    }).finally(() => { loading = undefined; changed(); });
    loading = { abort, done };
    changed();
  }
  async function stop() {
    loading?.abort.abort();
    await loading?.done;
  }

  async function automatic() {
    const { check: wanted, download: fetchToo } = options.settings();
    if (!network || closed || !wanted) return;
    await runCheck();
    if (!closed && fetchToo && release && !failure) download();
  }
  const handlers: Handlers = {
    'updates.status': status,
    'updates.check': async () => {
      if (!network) throw new Error('Проверка недоступна.');
      await runCheck();
      if (options.settings().download) download();
      return status();
    },
    'updates.download': () => { download(); return status(); },
    'updates.cancel': async () => { await stop(); return status(); },
    'updates.install': async () => {
      const target = release;
      if (!target?.asset || state !== 'ready') throw new Error('Установщик не готов.');
      const path = file(target.asset.file);
      // The file has lain on the disk since it was checked.
      const entry = await lstat(path).catch(() => undefined);
      if (!entry?.isFile() || entry.nlink !== 1 || await fingerprint(path) !== target.asset.sha256) {
        state = 'idle';
        fail(new UpdateError('damaged'));
        await tidy().catch(() => {});
        changed();
        throw new Error('Установщик повреждён.');
      }
      await options.install(path, { version: target.version, build: target.build });
      return null;
    },
    'updates.openPage': async () => {
      await options.openPage(origin.site + '/' + releasesRepository + '/releases' + (release ? '/tag/' + release.tag : ''));
      return null;
    },
  };
  return {
    handlers,
    /** The new version in words, for the menu bar. */
    available: () => release && releaseName(release),
    /** Looks soon after the start and then every few hours while the application runs. */
    start() {
      if (!network) return;
      // The installer of the version that runs now has done its work, even if nothing asks GitHub any more.
      void tidy(name => { const order = readTag(name.replace(/\.dmg$/, '')); return !!order && newer(order, running); }).catch(() => {});
      const again = setInterval(() => void automatic(), everyHours * 3_600_000);
      const first = setTimeout(() => void automatic(), firstCheck);
      timers = [again, first];
      timers.forEach(timer => timer.unref());
    },
    /** Another channel is another newest release; a switch turned on works at once. */
    async configured(patch: { updateChannel?: unknown; updateCheck?: unknown; updateDownload?: unknown }) {
      if (patch.updateChannel) { await check; await stop(); release = undefined; checkedAt = undefined; failure = undefined; state = 'idle'; }
      changed();
      await automatic();
    },
    async close() {
      closed = true;
      timers.forEach(clearTimeout);
      await stop();
    },
  };
}
export type UpdateService = ReturnType<typeof updateService>;
