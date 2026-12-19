import type { Storage } from '@flow/db';
import { visibleLog } from './log-access';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { Header } from 'tar';
import type { SessionLogger } from '@flow/logging';
import { runId } from '@flow/shared';

const exporting = new WeakSet<SessionLogger>();

async function folder(home: string) {
  let path = home;
  for (const name of ['', 'logs', 'support']) {
    path = join(path, name);
    if (name === 'support') {
      try { await mkdir(path, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    if (!(await lstat(path)).isDirectory()) throw new Error('Unsafe log destination');
  }
  return path;
}

function* archive(groups: Map<string, Buffer[]>) {
  for (const [path, lines] of groups) {
    const size = lines.reduce((n, line) => n + line.length, 0);
    const header = new Header({ path, size, type: 'File', mode: 0o600, mtime: new Date(0) });
    const block = Buffer.alloc(512);
    if (header.encode(block)) throw new Error('Invalid support entry');
    yield block;
    yield* lines.reverse();
    if (size % 512) yield Buffer.alloc(512 - size % 512);
  }
  yield Buffer.alloc(1024);
}

// Service files span sessions. Reconstruct their session slices from the
// same cleaned events instead of copying raw files or including other sessions.
export async function supportArchive(home: string, logs: SessionLogger, selected: string,db?:Storage) {
  const id = runId.parse(selected === 'current' ? logs.session : selected);
  if (exporting.has(logs)) throw new Error('Export in progress');
  exporting.add(logs);
  try {
    const session: Buffer[] = [];
    const groups = new Map([['session.jsonl', session]]);
    let bytes = 0;
    let filtered=false;
    await logs.visit(line => {
      if (!visibleLog(db,()=>[],line)) { filtered=true; return; }
      if (line.session !== id || !/^[a-z][a-z0-9-]{0,63}$/.test(line.source)) throw new Error('Unexpected session data');
      const data = Buffer.from(JSON.stringify(line) + '\n');
      bytes += data.length;
      if (bytes > 64 * 1024 * 1024) throw new Error('Session too large');
      session.push(data);
      if (line.source === 'core') return;
      const path = 'processes/' + line.source + '.jsonl';
      const service = groups.get(path) ?? [];
      service.push(data);
      groups.set(path, service);
    }, id);
    if (!session.length && filtered) session.push(Buffer.from(JSON.stringify({
      source:'core',event:'support.filtered',msg:'В этом сеансе нет доступных для экспорта событий.',
    })+'\n'));
    if (!session.length) throw new Error('Session unavailable');
    const name = id + '-' + randomUUID() + '.tar.gz';
    const path = join(await folder(home), name);
    const file = await open(path, 'wx', 0o600);
    try {
      await pipeline(archive(groups), createGzip(), file.createWriteStream());
    } catch (error) {
      await file.close();
      await unlink(path).catch(() => {});
      throw error;
    }
    return 'logs/support/' + name;
  } finally { exporting.delete(logs); }
}
