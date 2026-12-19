import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, unlink, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { events, logQuery, runId, type LogIndex, type LogLine, type LogQuery, type LogSource } from '@flow/shared';
import { directory, regular, unchanged, service, group, segments, readSegment, entries, indexed, decodeAt, stamp,
  type Kind, type Segment } from './segments.js';
import type { Redactor } from './redact.js';

const compress = promisify(gzip);
const dayMs = 86_400_000;
const kinds = Object.keys(group) as Kind[];

async function append(path: string, content: () => string) {
  const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(path, flags, 0o600);
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.nlink !== 1) throw new Error('Небезопасный файл журнала.');
    const value = content();
    await handle.writeFile(value);
    const after = await handle.stat();
    if (after.nlink !== 1 || after.size !== stats.size + Buffer.byteLength(value)) throw new Error('Журнал изменён.');
    return { stats, after };
  } finally { await handle.close(); }
}

export function logFiles(home: string, session: string, maxBytes: number, redactor: Redactor) {
  const parts = new Map<string, number>();
  const days = new Map<string, string>();
  let index: LogIndex | undefined;

  async function write(line: LogLine, json: string) {
    const day = line.ts.slice(0, 10);
    const folder = await directory(home, 'sessions');
    await rotate(join(folder, day + '_' + session), 'jsonl', json, line);
    if (line.run) await scoped('run', line.run, day, json, line);
    if (line.thread) await scoped('thread', line.thread, day, json, line);
    if (line.source !== 'core' && service.test(line.source)) {
      const root = await directory(home, 'processes');
      await mkdir(join(root, line.source), { recursive: true, mode: 0o700 });
      const dir = await directory(home, 'processes', line.source);
      await rotate(join(dir, day), 'log', json, line);
    }
  }

  async function scoped(kind: 'run' | 'thread', value: string, day: string, json: string, line: LogLine) {
    const id = runId.parse(value);
    const folder = await directory(home, group[kind]);
    const stem = join(folder, id);
    if (days.get(stem) !== day) {
      // On restart, keep the previous session's last part intact. The first part
      // for each new run or thread keeps its canonical <uuid>.jsonl name.
      let last = parts.get(stem) ?? -1;
      if (last < 0) {
        for (const file of await segments(home, kind, id)) last = Math.max(last, file.part);
      }
      parts.set(stem, last + 1);
      days.set(stem, day);
    }
    await rotate(stem, 'jsonl', json, line);
  }

  async function rotate(stem: string, extension: string, json: string, line: LogLine) {
    let part = parts.get(stem) ?? 0;
    for (;;) {
      const path = stem + (part ? '.' + part : '') + '.' + extension;
      const size = await regular(path).then(stats => stats.size, error => {
        if (error.code === 'ENOENT') return 0;
        throw error;
      });
      if (!size || size + Buffer.byteLength(json) <= maxBytes) {
        const clean = () => events['log.append'].parse(redactor.clean(line));
        const { stats, after } = await append(path, () => JSON.stringify(clean()) + '\n');
        if (index) {
          const key = relative(join(home, 'logs'), path).split(sep).join('/');
          const revision = redactor.revision();
          index.append(key, stats.size ? stamp(stats, revision) : undefined, stamp(after, revision), indexed(clean(), stats.size));
        }
        parts.set(stem, part);
        return;
      }
      part++;
    }
  }

  async function list(kind: Kind = 'session'): Promise<LogSource[]> {
    const latest = new Map<string, LogSource>();
    for (const { id, stat, archived } of await segments(home, kind)) {
      const current = latest.get(id);
      const updatedAt = stat.mtime.toISOString();
      if (!current || (current.archived && !archived) || (!!current.archived === archived && updatedAt > current.updatedAt!)) {
        latest.set(id, { id, updatedAt, kind, ...(archived && { archived: true }) });
      }
    }
    return [...latest.values()].sort((a, b) => a.id === session ? -1 : b.id === session ? 1 :
      Number(!!a.archived) - Number(!!b.archived) || b.updatedAt!.localeCompare(a.updatedAt!));
  }

  async function allFiles() {
    return (await Promise.all(kinds.map(kind => segments(home, kind)))).flat();
  }
  async function refresh(file: Segment) {
    if (!index || index.fresh(file.key, stamp(file.stat, redactor.revision()))) return;
    const bytes = await readSegment(home, file);
    const rows = Array.from(entries(bytes, file, redactor), ({ line, offset }) => indexed(line, offset));
    index.replace(file.key, stamp(file.stat, redactor.revision()), rows);
    return bytes;
  }
  async function rebuild(target: LogIndex | undefined = index) {
    if (!target) return;
    index = target;
    const files = await allFiles();
    target.keep(new Set(files.map(file => file.key)));
    for (const file of files) await refresh(file);
  }

  async function* read(file: Segment, needle?: string) {
    if (index && needle && [...needle].length >= 3 && !needle.includes('\0')) {
      const fresh = await refresh(file);
      const hits = index.matches(file.key, needle);
      if (!hits.length) return;
      const bytes = fresh ?? await readSegment(home, file);
      for (const { offset, digest } of hits) {
        const line = decodeAt(bytes, offset, file, redactor);
        if (line && indexed(line, offset).digest === digest) yield line;
      }
    } else {
      // One- and two-character substrings have no trigrams.
      for (const { line } of entries(await readSegment(home, file), file, redactor)) yield line;
    }
  }

  async function query(input: LogQuery, allow?:(line:LogLine)=>boolean): Promise<LogLine[]> {
    const filter = logQuery.parse(input);
    const rows: LogLine[] = [];
    const needle = filter.text?.toLowerCase();
    const kind = filter.kind ?? 'session';
    const id = kind === 'session' && filter.source === 'current' ? session : filter.source;
    const all = kind === 'session' && id === 'all';
    if (!all && !(kind === 'process' ? service.test(id) : runId.safeParse(id).success)) return [];
    let seek = filter.cursorSession && filter.cursor ? filter.cursorSession + ':' + filter.cursor : undefined;
    const cursor = !seek && filter.cursor ? Number(filter.cursor) : Infinity;
    const seen = new Set<string>();
    for (const file of await segments(home, kind, all ? undefined : id)) {
      for await (const line of read(file, needle)) {
        const key = line.session + ':' + line.seq;
        if (allow && !allow(line)) continue;
        if (seek) {
          if (key === seek) seek = undefined;
          continue;
        }
        if ((line.seq ?? 0) >= cursor || (filter.level && line.level !== filter.level)) continue;
        if (filter.seq && line.seq !== filter.seq) continue;
        if (filter.run && line.run !== filter.run) continue;
        if (filter.thread && line.thread !== filter.thread) continue;
        if (filter.emitter && line.source !== filter.emitter) continue;
        if (filter.repo && line.data?.repo !== filter.repo) continue;
        if (filter.workflowId && line.data?.workflowId !== filter.workflowId) continue;
        if (needle && !JSON.stringify(line).toLowerCase().includes(needle)) continue;
        if (line.seq && seen.has(key)) continue;
        seen.add(key);
        rows.push(line);
        if (rows.length >= 300) return rows;
      }
    }
    return rows;
  }

  async function visit(accept: (line: LogLine) => void, selected?: string) {
    const revision = redactor.revision();
    const id = selected === 'current' ? session : selected === undefined ? undefined : runId.parse(selected);
    for (const file of await segments(home, 'session', id)) {
      for await (const line of read(file)) accept(line);
    }
    if (revision !== redactor.revision()) throw new Error('Правила маскирования обновлены.');
  }

  async function prune(now: Date, retentionDays: number) {
    const cutoff = now.getTime() - retentionDays * dayMs;
    for (const file of await allFiles()) {
      if (file.stat.mtimeMs >= cutoff) continue;
      const path = join(home, 'logs', file.key);
      if (!file.archived) {
        const bytes = await readSegment(home, file);
        const safe = Array.from(entries(bytes, file, redactor), ({ line }) => JSON.stringify(line)).reverse();
        if (!safe.length) continue;
        const compressed = await compress(safe.join('\n') + '\n');
        const prefix = file.kind === 'session' ? '' : (file.kind === 'process' ? file.id : file.kind) + '_';
        const archive = await directory(home, 'archive');
        const destination = join(archive, prefix + file.key.split('/').at(-1) + '.gz');
        const temporary = join(archive, randomUUID() + '.tmp');
        const previous = await lstat(destination).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (previous && (!previous.isFile() || previous.nlink !== 1)) continue;
        // The live segment is authoritative if shutdown interrupted a prior rotation.
        try {
          await writeFile(temporary, compressed, { flag: 'wx', mode: 0o600, flush: true });
          await directory(home, 'archive');
          if (!unchanged(file.stat, await regular(path))) continue;
          await rename(temporary, destination);
        } finally { await unlink(temporary).catch(() => {}); }
      }
      await directory(home, ...file.key.split('/').slice(0, -1));
      if (unchanged(file.stat, await regular(path))) await unlink(path);
    }
    await rebuild();
  }

  return { write, list, query, prune, rebuild, visit };
}
