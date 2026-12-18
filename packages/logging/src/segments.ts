import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { events, runId, type IndexedLog, type LogLine, type LogSource } from '@flow/shared';
import type { Redactor } from './redact.js';

export const group = { session: 'sessions', run: 'runs', thread: 'codex', process: 'processes' };
export type Kind = LogSource['kind'];
export const sessionName = /^(\d{4}-\d{2}-\d{2})_([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})(?:\.([1-9][0-9]{0,7}))?\.jsonl$/;
export const scopeName = /^([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})(?:\.([1-9][0-9]{0,7}))?\.jsonl$/;
export const processName = /^(\d{4}-\d{2}-\d{2})(?:\.([1-9][0-9]{0,7}))?\.log$/;
export const service = /^(?:n8n|engine|codex-host|mcp-gateway|connectors)$/;
export const maxRead = 16 * 1024 * 1024;
const decompress = promisify(gunzip);

export async function directory(home: string, ...segments: string[]) {
  let path = home;
  for (const part of ['', 'logs', ...segments]) {
    path = join(path, part);
    if (!(await lstat(path)).isDirectory()) throw new Error('Недоступная папка журналов.');
  }
  return path;
}

export async function regular(file: string) {
  const stats = await lstat(file);
  if (!stats.isFile() || stats.nlink !== 1) throw new Error('Небезопасный файл журнала.');
  return stats;
}

export const stamp = (stats: Stats, revision: string | number) =>
  [stats.dev, stats.ino, stats.size, stats.mtimeMs, stats.ctimeMs, revision].join(':');
export function unchanged(before: Stats, after: Stats) {
  return after.isFile() && after.nlink === 1 && stamp(before, 0) === stamp(after, 0);
}

export interface Segment {
  kind: Kind;
  id: string;
  key: string;
  part: number;
  day: string;
  stat: Stats;
  archived: boolean;
}

function describe(kind: Kind, name: string, process?: string) {
  if (kind === 'session') {
    const match = sessionName.exec(name);
    if (match && runId.safeParse(match[2]).success) return { id: match[2]!, day: match[1]!, part: Number(match[3] ?? 0) };
  } else if (kind === 'process') {
    const match = processName.exec(name);
    if (match && process && service.test(process)) return { id: process, day: match[1]!, part: Number(match[2] ?? 0) };
  } else {
    const match = scopeName.exec(name);
    if (match && runId.safeParse(match[1]).success) return { id: match[1]!, day: '', part: Number(match[2] ?? 0) };
  }
}

export async function segments(home: string, kind: Kind, only?: string) {
  const result: Segment[] = [];
  const live = new Set<string>();
  async function scan(parts: string[], archived = false) {
    const folder = await directory(home, ...parts);
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (!entry.isFile() || (archived && !entry.name.endsWith('.gz'))) continue;
      let name = entry.name;
      let process = parts[1];
      if (archived) {
        name = name.slice(0, -3);
        if (kind !== 'session') {
          const i = name.indexOf('_');
          if (i <= 0) continue;
          process = name.slice(0, i);
          if (kind !== 'process' && process !== kind) continue;
          name = name.slice(i + 1);
        }
      }
      const info = describe(kind, name, process);
      if (!info || (only && only !== info.id)) continue;
      const unique = info.id + '/' + name;
      if (archived && live.has(unique)) continue;
      const stat = await regular(join(folder, entry.name));
      if (stat.size > maxRead) continue;
      if (!archived) live.add(unique);
      result.push({ ...info, kind, archived, stat, key: [...parts, entry.name].join('/') });
    }
  }
  if (kind !== 'process') await scan([group[kind]]);
  else {
    for (const entry of await readdir(await directory(home, group.process), { withFileTypes: true })) {
      if (entry.isDirectory() && service.test(entry.name) && (!only || entry.name === only)) {
        await scan([group.process, entry.name]);
      }
    }
  }
  await scan(['archive'], true);
  return result.sort((a, b) => b.day.localeCompare(a.day) || (a.id === b.id ? b.part - a.part :
    b.stat.mtimeMs - a.stat.mtimeMs || b.id.localeCompare(a.id)));
}

export async function readSegment(home: string, file: Segment) {
  const parts = file.key.split('/');
  const name = parts.pop()!;
  const folder = await directory(home, ...parts);
  const handle = await open(join(folder, name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!unchanged(file.stat, await handle.stat()) || file.stat.size > maxRead) throw new Error('Журнал изменён.');
    const bytes = Buffer.alloc(file.stat.size);
    let read = 0;
    while (read < bytes.length) {
      const chunk = await handle.read(bytes, read, bytes.length - read, read);
      if (!chunk.bytesRead) throw new Error('Журнал изменён.');
      read += chunk.bytesRead;
    }
    if (!unchanged(file.stat, await handle.stat())) throw new Error('Журнал изменён.');
    // A corrupt archive must not make the remaining retained sessions inaccessible.
    if (file.archived) return decompress(bytes, { maxOutputLength: maxRead }).catch(() => Buffer.alloc(0));
    return bytes;
  } finally { await handle.close(); }
}

export function indexed(line: LogLine, offset: number): IndexedLog {
  const text = JSON.stringify(line);
  return { text, offset, digest: createHash('sha256').update(text).digest('hex') };
}

export function decodeAt(bytes: Buffer, offset: number, file: Segment, redactor: Redactor) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= bytes.length || (offset > 0 && bytes[offset - 1] !== 10)) return;
  const end = bytes.indexOf(10, offset);
  if (end === offset || (end < 0 ? bytes.length : end) - offset > 512 * 1024) return;
  try {
    const raw = JSON.parse(bytes.toString('utf8', offset, end < 0 ? bytes.length : end));
    const parsed = events['log.append'].safeParse(redactor.clean(raw));
    if (!parsed.success) return;
    const line = parsed.data;
    if (!runId.safeParse(line.session).success || (line.source !== 'core' && !service.test(line.source))) return;
    if ((file.kind === 'process' ? line.source : line[file.kind]) !== file.id) return;
    if (file.day && file.day !== line.ts.slice(0, 10)) return;
    return line;
  } catch { return; }
}

export function* entries(bytes: Buffer, file: Segment, redactor: Redactor) {
  for (let end = bytes.length; end > 0;) {
    if (bytes[end - 1] === 10) end--;
    const offset = end ? bytes.lastIndexOf(10, end - 1) + 1 : 0;
    const line = decodeAt(bytes, offset, file, redactor);
    if (line) yield { line, offset };
    end = offset;
  }
}
