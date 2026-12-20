import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { SecretProvider } from '@flow/config';
import type { Redactor } from '@flow/logging';
import type { TeamServerConfig } from '@flow/shared';

const maxBytes = 64 * 1024 * 1024;
const maxFile = 16 * 1024 * 1024;
const days = 7;
const sessionFile = /^\d{4}-\d{2}-\d{2}_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}(?:\.[1-9]\d{0,7})?\.jsonl(\.gz)?$/;

/**
 * Every ${secret:…} reference in the server config, found by walking it, so a field added later is
 * masked too. The config itself holds no values (S5-11).
 */
export function secretRefs(config: TeamServerConfig) {
  const refs = new Set<string>();
  const walk = (value: unknown) => {
    if (typeof value === 'string') { if (/^\$\{secret:[^}]+\}$/.test(value)) refs.add(value); }
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') Object.values(value).forEach(walk);
  };
  walk(config);
  return [...refs];
}
// How a value may look once written: as is, escaped once or twice by JSON, or URL-encoded.
function forms(value: string) {
  const once = JSON.stringify(value).slice(1, -1);
  const list = [value, once, JSON.stringify(once).slice(1, -1)];
  try { list.push(encodeURIComponent(value)); } catch { /* Not a valid URL component. */ }
  return [...new Set(list)];
}
// Shorter values would match ordinary text; the redactor still masks them.
const checked = 8;

// Archives older than the logs they carry are removed when a new one is made.
async function prune(path: string, now: Date) {
  for (const name of await readdir(path)) {
    if (!/^[0-9a-f-]{36}\.tar\.gz$/.test(name)) continue;
    const info = await lstat(join(path, name)).catch(() => undefined);
    if (info?.isFile() && now.getTime() - info.mtimeMs > days * 24 * 3600_000) await unlink(join(path, name)).catch(() => undefined);
  }
}

async function folder(home: string) {
  let path = home;
  for (const name of ['', 'logs', 'support']) {
    path = join(path, name);
    if (name === 'support') {
      try { await mkdir(path, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    if (!(await lstat(path)).isDirectory()) throw new Error('Unsafe support destination');
  }
  return path;
}

async function safeFolder(path: string) {
  try { return (await lstat(path)).isDirectory(); } catch { return false; }
}
// The server's own session files (live and rotated), read without following links. The desktop's
// log reader only knows desktop sources, so the core reads its files here and masks every line.
async function* sessionLines(home: string) {
  for (const part of ['sessions', 'archive']) {
    const folder = join(home, 'logs', part);
    if (!await safeFolder(join(home, 'logs')) || !await safeFolder(folder)) continue;
    for (const name of (await readdir(folder)).sort()) {
      const match = sessionFile.exec(name);
      if (!match || (part === 'archive') !== !!match[1]) continue;
      const handle = await open(join(folder, name), constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => undefined);
      if (!handle) continue;
      let bytes: Buffer;
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.nlink !== 1 || info.size > maxFile) continue;
        bytes = await handle.readFile();
      } finally { await handle.close(); }
      if (match[1]) {
        try { bytes = gunzipSync(bytes, { maxOutputLength: maxFile }); } catch { continue; }
      }
      for (const text of bytes.toString('utf8').split('\n')) {
        if (!text) continue;
        try { yield JSON.parse(text) as unknown; } catch { /* A torn last line after a crash. */ }
      }
    }
  }
}

async function readKey(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => undefined);
  if (!handle) return undefined;
  try {
    const info = await handle.stat();
    return info.isFile() && info.size <= 64 * 1024 ? await handle.readFile('utf8') : undefined;
  } finally { await handle.close(); }
}

// A plain ustar entry: fixed owner, mode 0600 and time 0, so the archive names nothing of the host.
function header(name: string, size: number) {
  const block = Buffer.alloc(512);
  block.write(name, 0, 100, 'ascii');
  block.write('0000600\0', 100, 'ascii');
  block.write('0000000\0', 108, 'ascii');
  block.write('0000000\0', 116, 'ascii');
  block.write(size.toString(8).padStart(11, '0') + '\0', 124, 'ascii');
  block.write('00000000000\0', 136, 'ascii');
  block.write('        ', 148, 'ascii');
  block.write('0', 156, 'ascii');
  block.write('ustar\0' + '00', 257, 'ascii');
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
  return block;
}
function tar(entries: [string, Buffer][]) {
  const parts: Buffer[] = [];
  for (const [name, data] of entries) {
    parts.push(header(name, data.length), data);
    if (data.length % 512) parts.push(Buffer.alloc(512 - data.length % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

export interface SupportOptions {
  home: string;
  config: TeamServerConfig;
  secrets: SecretProvider;
  redactor: Pick<Redactor, 'protect' | 'clean'>;
  devices: () => { revoked: boolean }[];
  version: string;
  now?: () => Date;
}

/**
 * The team core's support archive (S5-11): the last week of its session logs, its config with
 * secret references only, and a summary. Every secret the config names is resolved only to be
 * masked; if a value still turns up, no archive is written.
 */
export async function supportArchive(options: SupportOptions) {
  const now = options.now?.() ?? new Date();
  const values: string[] = [];
  const secrets = [];
  for (const ref of secretRefs(options.config)) {
    // A missing secret is what support may be asked about: the archive names it, never a value.
    const value = await options.secrets.resolve(ref).catch(() => undefined);
    if (value) {
      for (const form of forms(value)) options.redactor.protect(form);
      values.push(value);
    }
    secrets.push({ ref, available: value !== undefined });
  }
  // The core's TLS key: the PEM pattern masks it as a block, its lines are masked one by one too.
  if (options.config.tls) {
    const pem = await readKey(options.config.tls.key);
    for (const line of pem?.split(/\r?\n/) ?? []) {
      if (!/^[A-Za-z0-9+/=]{40,}$/.test(line)) continue;
      options.redactor.protect(line);
      values.push(line);
    }
  }
  const since = new Date(now.getTime() - days * 24 * 3600_000).toISOString();
  const lines: Buffer[] = [];
  const sessions = new Set<string>();
  let bytes = 0;
  for await (const raw of sessionLines(options.home)) {
    const line = options.redactor.clean(raw);
    if (!line || typeof line !== 'object' || Array.isArray(line)) continue;
    const { ts, session } = line as { ts?: unknown; session?: unknown };
    if (typeof ts !== 'string' || ts < since) continue;
    const data = Buffer.from(JSON.stringify(line) + '\n');
    bytes += data.length;
    if (bytes > maxBytes) throw new Error('Logs too large');
    if (typeof session === 'string') sessions.add(session);
    lines.push(data);
  }
  const devices = options.devices();
  const summary = { server: options.version, createdAt: now.toISOString(), since, sessions: sessions.size, lines: lines.length,
    devices: { active: devices.filter(item => !item.revoked).length, revoked: devices.filter(item => item.revoked).length }, secrets };
  const entries: [string, Buffer][] = [
    ['summary.json', Buffer.from(JSON.stringify(summary, null, 2) + '\n')],
    ['config.json', Buffer.from(JSON.stringify(options.config, null, 2) + '\n')],
    ['sessions.jsonl', Buffer.concat(lines)],
  ];
  const plain = tar(entries);
  for (const value of values.filter(item => item.length >= checked)) {
    for (const form of forms(value)) {
      if (plain.includes(form)) throw new Error('A secret value reached the support archive');
    }
  }
  const target = await folder(options.home);
  await prune(target, now);
  const name = randomUUID() + '.tar.gz';
  const path = join(target, name);
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(gzipSync(plain));
  } catch (error) {
    await file.close();
    await unlink(path).catch(() => undefined);
    throw error;
  }
  await file.close();
  return { path: 'logs/support/' + name, lines: lines.length, sessions: sessions.size };
}
