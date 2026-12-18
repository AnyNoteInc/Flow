import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, readdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { events, logQuery, runId, type LogLine, type LogQuery, type LogSource } from '@flow/shared';
import type { Redactor } from './redact.js';

const compress = promisify(gzip);
const dayMs = 86_400_000;
const sessionName = /^(\d{4}-\d{2}-\d{2})_([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})(?:\.(\d+))?\.jsonl$/;
const scopeName = /^([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})(?:\.([1-9][0-9]{0,7}))?\.jsonl$/;
const group = { session: 'sessions', run: 'runs', thread: 'codex' } as const;
type Kind = keyof typeof group;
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
  const days = new Map<string, string>();
  async function write(line: LogLine, json: string) {
    const day = line.ts.slice(0, 10);
    const folder = await directory(home, 'sessions');
    await rotate(join(folder, day + '_' + session), 'jsonl', json);
    if (line.run) await scoped('run', line.run, day, json);
    if (line.thread) await scoped('thread', line.thread, day, json);
    if (line.source !== 'core' && service.test(line.source)) {
      const root = await directory(home, 'processes');
      await mkdir(join(root, line.source), { recursive: true, mode: 0o700 });
      const dir = await directory(home, 'processes', line.source);
      await rotate(join(dir, day), 'log', json);
    }
  }

  async function scoped(kind: 'run' | 'thread', value: string, day: string, json: string) {
    const id = runId.parse(value);
    const folder = await directory(home, group[kind]);
    const stem = join(folder, id);
    if (days.get(stem) !== day) {
      // On restart, keep the previous session's last part intact. The first part
      // for each new run or thread keeps its canonical <uuid>.jsonl name.
      let last = parts.get(stem) ?? -1;
      if (last < 0) {
        for (const name of await readdir(folder)) {
          const match = scopeName.exec(name);
          if (match?.[1] !== id) continue;
          await regular(join(folder, name));
          last = Math.max(last, Number(match[2] ?? 0));
        }
      }
      parts.set(stem, last + 1);
      days.set(stem, day);
    }
    await rotate(stem, 'jsonl', json);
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

  async function files(kind: Kind, only?: string) {
    const folder = await directory(home, group[kind]);
    const result = [];
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const match = (kind === 'session' ? sessionName : scopeName).exec(entry.name);
      if (!match || !entry.isFile()) continue;
      const [, day, id, part] = kind === 'session' ? match : ['', '', match[1], match[2]];
      if (!id || (only && only !== id) || !runId.safeParse(id).success) continue;
      const path = join(folder, entry.name);
      const stat = await regular(path);
      result.push({ path, id, part: Number(part ?? 0), day: day ?? '', date: stat.mtime });
    }
    return result.sort((a, b) => b.day.localeCompare(a.day) || b.part - a.part);
  }

  async function list(kind: Kind = 'session'): Promise<LogSource[]> {
    const latest = new Map<string, Date>();
    for (const { id, date } of await files(kind)) {
      if ((latest.get(id)?.getTime() ?? 0) < date.getTime()) latest.set(id, date);
    }
    return [...latest].sort(([a, x], [b, y]) => a === session ? -1 : b === session ? 1 : y.getTime() - x.getTime())
      .map(([id, date]) => ({ id, updatedAt: date.toISOString(), kind }));
  }

  async function query(input: LogQuery): Promise<LogLine[]> {
    const filter = logQuery.parse(input);
    const rows: LogLine[] = [];
    const needle = filter.text?.toLowerCase();
    const kind = filter.kind ?? 'session';
    const id = kind === 'session' && filter.source === 'current' ? session : filter.source;
    if (!runId.safeParse(id).success) return [];
    let seek = filter.cursorSession && filter.cursor ? filter.cursorSession + ':' + filter.cursor : undefined;
    const cursor = !seek && filter.cursor ? Number(filter.cursor) : Infinity;
    // Look up IDs from the directory listing. Renderer strings are never joined into paths.
    for (const file of await files(kind, id)) {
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
          if (line[kind] !== id) continue;
          if (seek) {
            if (line.session + ':' + line.seq === seek) seek = undefined;
            continue;
          }
          if ((line.seq ?? 0) >= cursor || (filter.level && line.level !== filter.level)) continue;
          if (filter.run && line.run !== filter.run) continue;
          if (filter.thread && line.thread !== filter.thread) continue;
          if (filter.emitter && line.source !== filter.emitter) continue;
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
    await archiveFrom(await directory(home, group.run), 'run_', scopeName);
    await archiveFrom(await directory(home, group.thread), 'thread_', scopeName);
    const services = await directory(home, 'processes');
    for (const entry of await readdir(services, { withFileTypes: true })) {
      if (entry.isDirectory() && service.test(entry.name)) {
        await archiveFrom(await directory(home, 'processes', entry.name), entry.name + '_', processName);
      }
    }
    for (const entry of await readdir(archive, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.gz')) continue;
      const name = entry.name.slice(0, -3);
      const scopedArchive = /^(run|thread)_/.test(name) && scopeName.test(name.slice(name.indexOf('_') + 1));
      if (!scopedArchive && !sessionName.test(name) && !/^[a-z][a-z0-9-]{0,63}_\d{4}-\d{2}-\d{2}(?:\.\d+)?\.log$/.test(name)) continue;
      const path = join(archive, entry.name);
      if ((await regular(path)).mtimeMs < cutoff) await unlink(path);
    }
  }

  return { write, list, query, prune };
}
