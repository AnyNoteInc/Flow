import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, readdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { events, type LogLine, type LogQuery, type LogSource } from '@flow/shared';
import type { Redactor } from './redact.js';

const compress = promisify(gzip);
const dayMs = 86_400_000;
const sessionName = /^(\d{4}-\d{2}-\d{2})_([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})(?:\.(\d+))?\.jsonl$/;
const processName = /^\d{4}-\d{2}-\d{2}(?:\.\d+)?\.log$/;
const service = /^[a-z][a-z0-9-]{0,63}$/;
const maxRead = 16 * 1024 * 1024;

async function directory(home: string, ...segments: string[]) {
  let path = home;
  for (const part of ['', 'logs', ...segments]) {
    path = join(path, part);
    if (!(await lstat(path)).isDirectory()) throw new Error('Недоступная папка журналов.');
  }
  return path;
}

async function regular(file: string) {
  const stats = await lstat(file);
  if (!stats.isFile() || stats.nlink !== 1) throw new Error('Небезопасный файл журнала.');
  return stats;
}

function unchanged(before: Stats, after: Stats) {
  return after.isFile() && after.nlink === 1 && before.dev === after.dev && before.ino === after.ino &&
    before.size === after.size && before.mtimeMs === after.mtimeMs;
}

async function append(path: string, value: string) {
  const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(path, flags, 0o600);
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.nlink !== 1) throw new Error('Небезопасный файл журнала.');
    await handle.writeFile(value);
  } finally {
    await handle.close();
  }
}

export function logFiles(home: string, session: string, maxBytes: number, redactor: Redactor) {
  const parts = new Map<string, number>();
  async function write(line: LogLine, json: string) {
    const day = line.ts.slice(0, 10);
    const folder = await directory(home, 'sessions');
    await rotate(join(folder, day + '_' + session), 'jsonl', json);
    if (line.source !== 'core' && service.test(line.source)) {
      const root = await directory(home, 'processes');
      await mkdir(join(root, line.source), { recursive: true, mode: 0o700 });
      const dir = await directory(home, 'processes', line.source);
      await rotate(join(dir, day), 'log', json);
    }
  }

  async function rotate(stem: string, extension: string, json: string) {
    let part = parts.get(stem) ?? 0;
    for (;;) {
      const path = stem + (part ? '.' + part : '') + '.' + extension;
      const size = await regular(path).then(stats => stats.size, error => {
        if (error.code === 'ENOENT') return 0;
        throw error;
      });
      if (!size || size + Buffer.byteLength(json) <= maxBytes) {
        await append(path, json);
        parts.set(stem, part);
        return;
      }
      part++;
    }
  }

  async function files() {
    const folder = await directory(home, 'sessions');
    const result = [];
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const match = sessionName.exec(entry.name);
      if (!match || !entry.isFile()) continue;
      const path = join(folder, entry.name);
      const stat = await regular(path);
      result.push({ path, id: match[2]!, part: Number(match[3] ?? 0), day: match[1]!, date: stat.mtime });
    }
    return result.sort((a, b) => b.day.localeCompare(a.day) || b.part - a.part);
  }

  async function list(): Promise<LogSource[]> {
    const latest = new Map<string, Date>();
    for (const { id, date } of await files()) {
      if ((latest.get(id)?.getTime() ?? 0) < date.getTime()) latest.set(id, date);
    }
    return [...latest].sort(([a, x], [b, y]) => a === session ? -1 : b === session ? 1 : y.getTime() - x.getTime())
      .map(([id, date]) => ({ id, updatedAt: date.toISOString(), kind: 'session' }));
  }

  async function query(filter: LogQuery): Promise<LogLine[]> {
    const rows: LogLine[] = [];
    const needle = filter.text?.toLowerCase();
    const cursor = filter.cursor ? Number(filter.cursor) : Infinity;
    const id = filter.source === 'current' ? session : filter.source;
    // Look up IDs from the directory listing. Renderer strings are never joined into paths.
    for (const file of await files()) {
      if (file.id !== id) continue;
      const handle = await open(file.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const stats = await handle.stat();
        if (!stats.isFile() || stats.nlink !== 1 || stats.size > maxRead) continue;
        for (const raw of (await handle.readFile('utf8')).trimEnd().split('\n').reverse()) {
          let entry;
          try { entry = events['log.append'].safeParse(JSON.parse(raw)); } catch { continue; }
          if (!entry.success) continue;
          const clean = events['log.append'].safeParse(redactor.clean(entry.data));
          if (!clean.success) continue;
          const line = clean.data;
          if (line.session !== id || (line.seq ?? 0) >= cursor || (filter.level && line.level !== filter.level)) continue;
          if (filter.repo && line.data?.repo !== filter.repo) continue;
          if (filter.workflowId && line.data?.workflowId !== filter.workflowId) continue;
          if (needle && !JSON.stringify(line).toLowerCase().includes(needle)) continue;
          rows.push(line);
          if (rows.length >= 300) return rows;
        }
      } finally { await handle.close(); }
    }
    return rows;
  }

  async function prune(now: Date, retentionDays: number) {
    const archive = await directory(home, 'archive');
    const cutoff = now.getTime() - retentionDays * dayMs;
    async function archiveFrom(folder: string, prefix: string, pattern: RegExp) {
      for (const entry of await readdir(folder, { withFileTypes: true })) {
        if (!entry.isFile() || !pattern.test(entry.name)) continue;
        const path = join(folder, entry.name);
        const stat = await regular(path);
        if (stat.mtimeMs >= cutoff || stat.size > maxRead) continue;
        const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          if (!unchanged(stat, await handle.stat())) continue;
          const compressed = await compress(await handle.readFile());
          await directory(home, 'archive');
          await writeFile(join(archive, prefix + entry.name + '.gz'), compressed, { flag: 'wx', mode: 0o600 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
          throw error;
        } finally { await handle.close(); }
        if (unchanged(stat, await regular(path))) await unlink(path);
      }
    }
    await archiveFrom(await directory(home, 'sessions'), '', sessionName);
    const services = await directory(home, 'processes');
    for (const entry of await readdir(services, { withFileTypes: true })) {
      if (entry.isDirectory() && service.test(entry.name)) {
        await archiveFrom(await directory(home, 'processes', entry.name), entry.name + '_', processName);
      }
    }
    for (const entry of await readdir(archive, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.gz')) continue;
      const name = entry.name.slice(0, -3);
      if (!sessionName.test(name) && !/^[a-z][a-z0-9-]{0,63}_\d{4}-\d{2}-\d{2}(?:\.\d+)?\.log$/.test(name)) continue;
      const path = join(archive, entry.name);
      if ((await regular(path)).mtimeMs < cutoff) await unlink(path);
    }
  }

  return { write, list, query, prune };
}
