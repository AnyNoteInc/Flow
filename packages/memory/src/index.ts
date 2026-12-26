import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync,
  renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { TextDecoder } from 'node:util';
import {
  memoryEntry, memoryId, memoryScope, scopeName, type MemoryScope, type MemoryDocument, type MemoryEntry, type IndexedMemory,
} from '@flow/shared';
import { parseMarkdown } from './markdown.js';

export { parseMarkdown };

export interface MemoryArea { kind?: MemoryScope['kind']; key?: string }
interface LibraryOptions {
  home: string;
  current(): boolean;
  sensitive(value: string): boolean;
  project(key: string): boolean;
  verifiesRule?(entry: MemoryEntry): boolean;
  teams?(): Map<string, string>;
  teamContent?(key: string, text: string | null): boolean;
  index: {
    bound(): boolean;
    rebuild(documents: MemoryDocument[]): void;
    list(query?: string, area?: MemoryArea): IndexedMemory[];
  };
}
const maximum = 1_048_576;
const directories = { agent: 'agents', repo: 'repos', workflow: 'workflows' } as const;
function directory(path: string) {
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) throw new Error('Unsafe memory directory');
  return path;
}
function read(file: string) {
  directory(dirname(file));
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile() || info.size > maximum || info.nlink !== 1) throw new Error('Unsafe memory file');
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const now = fstatSync(fd);
    if (now.ino !== info.ino || now.dev !== info.dev || now.size !== info.size || now.nlink !== 1)
      throw new Error('Replaced memory file');
    return new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(readFileSync(fd));
  } finally { closeSync(fd); }
}

export function memoryLibrary(options: LibraryOptions) {
  if (!lstatSync(options.home).isDirectory()) throw new Error('Unsafe profile');
  const home = realpathSync(options.home);
  const root = join(home, 'memory');
  const identity = lstatSync(directory(root));
  let previous: string | undefined;
  function ready() {
    if (!options.current() || !options.index.bound()) throw new Error('Память этого профиля недоступна.');
    const now = lstatSync(directory(root));
    if (identity.ino !== now.ino || identity.dev !== now.dev) throw new Error('Replaced library');
  }
  function permitted(scope: MemoryScope) {
    if (options.sensitive(JSON.stringify(scope))) return false;
    return (scope.kind !== 'repo' && scope.kind !== 'team') || options.project(scope.key);
  }
  function visible(entry: MemoryEntry) {
    return permitted(entry.scope) && !entry.source.internal && (!entry.source.repo || options.project(entry.source.repo));
  }
  function file(scope: MemoryScope) {
    ready();
    if (!permitted(scope)) throw new Error('Недоступная область памяти.');
    if (scope.kind === 'team') {
      const repo = options.teams?.().get(scope.key);
      if (!repo) throw new Error('Unavailable team memory');
      return join(directory(repo), '.flow', 'memory.md');
    }
    return 'key' in scope ? join(root, directories[scope.kind], scope.key + '.md') : join(root, scope.kind + '.md');
  }
  function load(raw: MemoryScope) {
    const scope = memoryScope.parse(raw);
    const path = file(scope);
    const data = read(path);
    if (scope.kind === 'team' && options.teamContent && !options.teamContent(scope.key, data)) throw new Error('Unverified team memory');
    const parsed = parseMarkdown(scope, data);
    // A handwritten ok:rule comment is not evidence. Keep the file readable
    // after state reset, but drop the trusted origin and its source link.
    for (const entry of parsed.document.entries) {
      if (entry.confirmedBy === 'rule' && !options.verifiesRule?.(entry)) {
        entry.confirmedBy = 'file';
        entry.by = 'user';
        entry.source = { kind: 'file', id: 'manual', external: 'unknown', internal: entry.source.internal, repo: entry.source.repo };
      }
    }
    if (parsed.document.entries.some(entry => options.sensitive(JSON.stringify(entry)) || options.sensitive(entry.text))) throw new Error('Unsafe note');
    return { ...parsed, path, data };
  }
  function refresh() {
    ready();
    const scopes: MemoryScope[] = [{ kind: 'user' }, { kind: 'people' }];
    const errors = new Set<string>();
    for (const kind of Object.keys(directories) as (keyof typeof directories)[]) {
      try {
        for (const name of readdirSync(directory(join(root, directories[kind]))).sort()) {
          if (!/\.md$/i.test(name)) continue;
          const scope = memoryScope.safeParse({ kind, key: name.slice(0, -3) });
          if (!scope.success || !name.endsWith('.md')) { errors.add(directories[kind]); continue; }
          if (permitted(scope.data)) scopes.push(scope.data);
        }
      } catch { errors.add(directories[kind]); }
    }
    for (const key of options.teams?.().keys() ?? []) if (options.project(key)) scopes.push({ kind: 'team', key });
    const documents: MemoryDocument[] = [];
    const ids = new Map<string, string>();
    for (const scope of scopes) {
      const name = scopeName(scope);
      try {
        const { document } = load(scope);
        const entries = document.entries.filter(visible);
        for (const entry of entries) {
          const duplicate = ids.get(entry.id);
          if (duplicate) { errors.add(duplicate); errors.add(name); }
          ids.set(entry.id, name);
        }
        if (entries.length) documents.push({ ...document, entries });
      } catch { errors.add(name); }
    }
    const valid = documents.filter(doc => !errors.has(scopeName(doc.scope)));
    const revision = JSON.stringify(valid.map(doc => [scopeName(doc.scope), doc.revision, doc.entries.map(entry => entry.id)]));
    if (revision !== previous) {
      ready();
      options.index.rebuild(valid);
      previous = revision;
    }
    return [...errors];
  }

  function snapshot(scope: MemoryScope) {
    const { document } = load(scope);
    return { ...document, entries: document.entries.filter(visible) };
  }
  function list(query?: string, area?: MemoryArea) {
    const errors = refresh();
    return { errors, items: options.index.list(query, area).filter(row => visible(row.entry)) };
  }
  function change(raw: MemoryScope, revision: string | null, key: string, input: MemoryEntry | null, prepare?: (revision: string) => void) {
    const scope = memoryScope.parse(raw);
    const id = memoryId.parse(key);
    if (scope.kind === 'team') throw new Error('Изменения командной памяти проходят через MR.');
    const current = load(scope);
    if (current.document.revision !== revision) throw new Error('Файл памяти изменился.');
    const old = current.document.entries.find(item => item.id === id);
    if (old && !visible(old)) throw new Error('Недоступная запись.');
    const entry = input && memoryEntry.parse(input);
    if (entry && (entry.id !== id || scopeName(entry.scope) !== scopeName(scope) || !visible(entry) ||
      options.sensitive(JSON.stringify(entry)) || options.sensitive(entry.text))) throw new Error('Invalid memory entry');
    const errors = refresh();
    if (errors.includes(scopeName(scope)) || (!old && options.index.list().some(item => item.entry.id === id)))
      throw new Error('Duplicate or invalid memory entry');
    const text = current.change(id, entry);
    if (Buffer.byteLength(text) > maximum) throw new Error('Memory file too large');
    const next = parseMarkdown(scope, text).document;
    const temporary = join(dirname(current.path), '.' + randomUUID() + '.tmp');
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
      if (file(scope) !== current.path || read(current.path) !== current.data) throw new Error('Файл памяти изменился.');
      prepare?.(next.revision!);
      if (file(scope) !== current.path || read(current.path) !== current.data) throw new Error('Файл памяти изменился.');
      renameSync(temporary, current.path);
    } catch (error) {
      try { directory(dirname(temporary)); unlinkSync(temporary); } catch { /* Only our own temporary file is disposable. */ }
      throw error;
    }
    previous = undefined;
    refresh();
    return next.revision!;
  }
  return { list, refresh, snapshot, change };
}
export type MemoryLibrary = ReturnType<typeof memoryLibrary>;

export { selectContext, visibleToTask, type MemoryTask } from './context.js';

export { cleanupFindings, type Finding } from './cleanup.js';
