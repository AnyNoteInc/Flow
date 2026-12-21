import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { extract } from 'tar';
import type { Runtime } from './sidecar.js';

interface ComponentOptions {
  root: string;
  directoryUrl: string;
  sha256: string;
  version: string;
  nodeMajor: string;
  launcher: string;
  signal: AbortSignal;
}
export const platformId = process.platform + '-' + process.arch;
export const nodeExecutable = process.platform === 'win32' ? 'node.exe' : 'node';

export function componentLocation(base: string, version: string) {
  const url = new URL(base);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid component location');
  url.pathname = url.pathname.replace(/\/?$/, '/') + 'n8n-' + version + '-' + platformId + '.tar.gz';
  return url;
}

export function safeArchiveEntry(path: string, type: string) {
  if (!['File', 'Directory'].includes(type) || /[:\\]/.test(path) || [...path].some(char => char.charCodeAt(0) < 32)) return false;
  const parts = path.replace(/\/$/, '').split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) return false;
  return ['node_modules', 'extensions'].includes(parts[0]!) ||
    (parts.length === 1 && [nodeExecutable, 'component.json'].includes(path) && type === 'File');
}

async function verify(file: string, expected: string, signal: AbortSignal) {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.nlink !== 1) return false;
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
    return hash.digest('hex') === expected;
  } catch { return false; }
}

type Expected = Pick<ComponentOptions, 'version' | 'nodeMajor' | 'launcher'>;
async function runtimeIn(folder: string, { version, nodeMajor, launcher }: Expected): Promise<Runtime> {
  const info = JSON.parse(await readFile(join(folder, 'component.json'), 'utf8'));
  if (info.n8n !== version || info.platform !== platformId || info.node.split('.')[0] !== nodeMajor) {
    throw new Error('Unexpected n8n component');
  }
  return {
    node: join(folder, nodeExecutable), cli: join(folder, 'node_modules/n8n/bin/n8n'),
    launcher, version, nodeMajor, extensions: join(folder, 'extensions'),
  };
}

/** The n8n inside the app, covered by its signature. Undefined when this build ships without one. */
export async function bundledComponent(folder: string, expected: Expected) {
  const info = await lstat(folder).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return;
    throw error;
  });
  if (!info) return;
  if (!info.isDirectory()) throw new Error('Unexpected n8n component');
  return runtimeIn(folder, expected);
}

// The digest and HTTPS origin come from the app build. Cached executables are not trusted.
export async function obtainComponent(options: ComponentOptions) {
  const { root, directoryUrl, version, nodeMajor, sha256, launcher, signal } = options;
  const url = componentLocation(directoryUrl, version);
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error('Missing component digest');
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await lstat(root)).isDirectory()) throw new Error('Unsafe component directory');
  const archive = join(root, sha256 + '.tar.gz');
  const folder = await mkdtemp(join(root, 'runtime-'));
  const dispose = () => rm(folder, { recursive: true, force: true });
  try {
    if (!await verify(archive, sha256, signal)) {
      const partial = join(folder, 'download');
      const response = await fetch(url, {
        redirect: 'error', credentials: 'omit', signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]),
      });
      if (!response.ok || !response.body) throw new Error('Could not download component');
      let bytes = 0;
      const limit = new Transform({
        transform(chunk, _encoding, next) {
          bytes += chunk.byteLength;
          if (bytes > 1_073_741_824) next(new Error('Component too large'));
          else next(null, chunk);
        },
      });
      await pipeline(response.body, limit, createWriteStream(partial, { flags: 'wx', mode: 0o600 }), { signal });
      if (!await verify(partial, sha256, signal)) throw new Error('Component integrity error');
      await rename(partial, archive);
    }
    signal.throwIfAborted();
    let invalid = false;
    const digest = createHash('sha256');
    async function* validatedBytes() {
      for await (const chunk of createReadStream(archive, { signal })) {
        digest.update(chunk);
        yield chunk;
      }
    }
    await extract({
      cwd: folder, input: validatedBytes(), strict: true, preservePaths: false, preserveOwner: false,
      filter: (name, entry) => {
        if (signal.aborted || !safeArchiveEntry(name, entry.type)) invalid = true;
        return !invalid;
      },
    });
    signal.throwIfAborted();
    if (invalid || digest.digest('hex') !== sha256) throw new Error('Invalid component archive');
    return { runtime: await runtimeIn(folder, { version, nodeMajor, launcher }), dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
