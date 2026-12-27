import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync,
  renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { TextDecoder } from 'node:util';
import {
  memoryEntry, memoryId, memoryScope, scopeName, type MemoryScope, type MemoryDocument, type MemoryEntry, type MemoryProblem, type IndexedMemory,
} from '@flow/shared';
import { maximumNotes, MemoryFileError, parseMarkdown } from './markdown.js';

export { parseMarkdown };

export interface MemoryArea { kind?: MemoryScope['kind']; key?: string }
interface LibraryOptions {
  home: string;
  current(): boolean;
  sensitive(value: string): boolean;
  /** Whether the notes of this repository may reach an agent. The person sees them in any case. */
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
/** A change that did not happen, for a reason the person can act on. */
export class MemoryChangeError extends Error {
  constructor(readonly reason: 'changed' | 'full' | 'file') { super('Memory not changed'); }
}
const maximum = 1_048_576;
const directories = { agent: 'agents', repo: 'repos', workflow: 'workflows', topic: 'topics' } as const;
function directory(path: string) {
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) throw new Error('Unsafe memory directory');
  return path;
}
/** The text of a file inside a checked folder; null when there is none. No links, at most 1 MB, UTF-8 only. */
export function readMemoryFile(file: string) {
  directory(dirname(file));
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile() || info.nlink !== 1) throw new MemoryFileError('unreadable');
  if (info.size > maximum) throw new MemoryFileError('size');
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const now = fstatSync(fd);
    if (now.ino !== info.ino || now.dev !== info.dev || now.size !== info.size || now.nlink !== 1)
      throw new Error('Replaced memory file');
    return { text: new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(readFileSync(fd)), written: now.mtime };
  } finally { closeSync(fd); }
}

export function memoryLibrary(options: LibraryOptions) {
  if (!lstatSync(options.home).isDirectory()) throw new Error('Unsafe profile');
  const home = realpathSync(options.home);
  const root = join(home, 'memory');
  const identity = lstatSync(directory(root));
  let previous: string | undefined;
  let matters: { key: string; title: string }[] = [];
  function ready() {
    if (!options.current() || !options.index.bound()) throw new Error('Память этого профиля недоступна.');
    const now = lstatSync(directory(root));
    if (identity.ino !== now.ino || identity.dev !== now.dev) throw new Error('Replaced library');
  }
  const lent = (scope: MemoryScope) => (scope.kind !== 'repo' && scope.kind !== 'team') || options.project(scope.key);
  // What an agent may see: nothing of a repository whose code stays on this computer (S6-13).
  function visible(entry: MemoryEntry) {
    return lent(entry.scope) && !entry.source.internal && (!entry.source.repo || options.project(entry.source.repo));
  }
  function file(scope: MemoryScope) {
    ready();
    if (options.sensitive(JSON.stringify(scope))) throw new Error('Недоступная область памяти.');
    if (scope.kind === 'team') {
      const repo = options.project(scope.key) && options.teams?.().get(scope.key);
      if (!repo) throw new Error('Unavailable team memory');
      return join(directory(repo), '.flow', 'memory.md');
    }
    return 'key' in scope ? join(root, directories[scope.kind], scope.key + '.md') : join(root, scope.kind + '.md');
  }
  // A folder of an earlier version has no `topics`.
  const folder = (kind: keyof typeof directories) => {
    const path = join(root, directories[kind]);
    return kind === 'topic' && !lstatSync(path, { throwIfNoEntry: false }) ? undefined : directory(path);
  };
  const read = (scope: MemoryScope, path: string) => scope.kind === 'topic' && !folder('topic') ? null : readMemoryFile(path);
  function load(raw: MemoryScope) {
    const scope = memoryScope.parse(raw);
    const path = file(scope);
    const data = read(scope, path);
    if (scope.kind === 'team' && options.teamContent && !options.teamContent(scope.key, data?.text ?? null)) throw new Error('Unverified team memory');
    const parsed = parseMarkdown(scope, data?.text ?? null, { written: data?.written,
      sensitive: entry => options.sensitive(JSON.stringify(entry)) || options.sensitive(entry.text) });
    // A handwritten ok:rule comment is not evidence. Keep the file readable
    // after state reset, but drop the trusted origin and its source link.
    for (const entry of parsed.document.entries) {
      if (entry.confirmedBy === 'rule' && !options.verifiesRule?.(entry)) {
        entry.confirmedBy = 'file';
        entry.by = 'user';
        entry.source = { kind: 'file', id: 'manual', external: 'unknown', internal: entry.source.internal, repo: entry.source.repo };
      }
    }
    return { ...parsed, path, data: data?.text ?? null };
  }
  // Only a name to show. A file of a team is named by its repository, never by a path outside the memory folder.
  function label(scope: MemoryScope, path: string) {
    return scope.kind === 'team' ? scope.key + '/.flow/memory.md' : relative(home, path);
  }
  function refresh(): MemoryProblem[] {
    ready();
    const scopes: MemoryScope[] = [{ kind: 'user' }, { kind: 'people' }];
    const problems: MemoryProblem[] = [];
    for (const kind of Object.keys(directories) as (keyof typeof directories)[]) {
      const place = 'memory/' + directories[kind];
      try {
        const path = folder(kind);
        for (const name of path ? readdirSync(path).sort() : []) {
          if (!/^[^.].*\.md$/i.test(name)) continue;
          const scope = memoryScope.safeParse({ kind, key: name.slice(0, -3) });
          if (scope.success && name.endsWith('.md') && !options.sensitive(name)) scopes.push(scope.data);
          else problems.push({ file: options.sensitive(name) ? place : (place + '/' + name).slice(0, 300), reason: 'name' });
        }
      } catch { problems.push({ file: place, reason: 'unreadable' }); }
    }
    for (const key of options.teams?.().keys() ?? []) if (options.project(key)) scopes.push({ kind: 'team', key });
    const documents: MemoryDocument[] = [];
    const ids = new Set<string>();
    for (const scope of scopes) {
      let name = scopeName(scope);
      try {
        name = label(scope, file(scope));
        const { document, problems: lines } = load(scope);
        for (const { line, reason } of lines) problems.push({ file: name, line, reason });
        // A copied file repeats the ids of the first one. The first keeps them, the copy is reported.
        const entries = document.entries.filter(entry => !ids.has(entry.id));
        if (entries.length < document.entries.length) problems.push({ file: name, reason: 'duplicate' });
        for (const entry of entries) ids.add(entry.id);
        documents.push({ ...document, entries });
      } catch (error) { problems.push({ file: name, reason: error instanceof MemoryFileError ? error.reason : 'unreadable' }); }
    }
    const revision = JSON.stringify(documents.map(doc => [scopeName(doc.scope), doc.revision, doc.entries.map(entry => entry.id)]));
    if (revision !== previous) {
      ready();
      options.index.rebuild(documents.filter(doc => doc.entries.length));
      previous = revision;
      matters = documents.flatMap(({ scope, title }) => scope.kind === 'topic' ? [{ key: scope.key, title: title ?? scope.key }] : []);
    }
    return problems;
  }

  function snapshot(scope: MemoryScope) { return load(scope).document; }
  /** What an agent may find. */
  function list(query?: string, area?: MemoryArea) {
    refresh();
    return options.index.list(query, area).filter(row => visible(row.entry));
  }
  /** Everything of the person, with what is wrong in the files. A note no agent gets is marked. */
  function browse(query?: string, area?: MemoryArea) {
    const problems = refresh();
    return { problems, items: options.index.list(query, area).map(row => visible(row.entry) ? row : { ...row, closed: true as const }) };
  }
  /** The matters of the person: every file in `topics`, with or without notes. */
  function topics() {
    refresh();
    return matters;
  }
  function open(raw: MemoryScope) {
    const scope = memoryScope.parse(raw);
    if (scope.kind === 'team') throw new Error('Изменения командной памяти проходят через MR.');
    try { return { scope, current: load(scope) }; }
    catch (error) { throw error instanceof MemoryFileError ? new MemoryChangeError('file') : error; }
  }
  function checked(scope: MemoryScope, id: string, input: MemoryEntry) {
    const entry = memoryEntry.parse(input);
    if (entry.id !== id || scopeName(entry.scope) !== scopeName(scope) ||
        options.sensitive(JSON.stringify(entry)) || options.sensitive(entry.text)) throw new Error('Invalid memory entry');
    return entry;
  }
  function commit(scope: MemoryScope, current: ReturnType<typeof load>, text: string, prepare?: (revision: string) => void) {
    if (Buffer.byteLength(text) > maximum) throw new MemoryChangeError('full');
    let next;
    try { next = parseMarkdown(scope, text).document; }
    catch (error) { throw error instanceof MemoryFileError ? new MemoryChangeError('full') : error; }
    if (scope.kind === 'topic' && !folder('topic')) mkdirSync(join(root, directories.topic), { mode: 0o700 });
    const same = () => file(scope) === current.path && (readMemoryFile(current.path)?.text ?? null) === current.data;
    const temporary = join(dirname(current.path), '.' + randomUUID() + '.tmp');
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
      if (!same()) throw new MemoryChangeError('changed');
      prepare?.(next.revision!);
      if (!same()) throw new MemoryChangeError('changed');
      renameSync(temporary, current.path);
    } catch (error) {
      try { directory(dirname(temporary)); unlinkSync(temporary); } catch { /* Only our own temporary file is disposable. */ }
      throw error;
    }
    previous = undefined;
    refresh();
    return next.revision!;
  }
  function change(raw: MemoryScope, revision: string | null, key: string, input: MemoryEntry | null, prepare?: (revision: string) => void) {
    const id = memoryId.parse(key);
    const { scope, current } = open(raw);
    if (current.document.revision !== revision) throw new MemoryChangeError('changed');
    const entry = input && checked(scope, id, input);
    const known = current.document.entries.some(item => item.id === id);
    refresh();
    const owners = options.index.list().filter(item => item.entry.id === id);
    if (owners.some(item => scopeName(item.entry.scope) !== scopeName(scope)) || (!known && owners.length))
      throw new Error('Duplicate memory entry');
    return commit(scope, current, current.change(id, entry), prepare);
  }
  /** Adds new notes in one write, whatever else the file holds. `title` names a matter that has no file yet. */
  function append(raw: MemoryScope, entries: MemoryEntry[], title?: string, prepare?: (revision: string) => void) {
    const { scope, current } = open(raw);
    const added = entries.map(entry => checked(scope, entry.id, entry));
    refresh();
    const ids = new Set(added.map(entry => entry.id));
    if (!added.length || ids.size !== added.length || options.index.list().some(item => ids.has(item.entry.id)) ||
        current.document.entries.some(entry => ids.has(entry.id))) throw new Error('Duplicate memory entry');
    if (current.document.entries.length + added.length > maximumNotes) throw new MemoryChangeError('full');
    return commit(scope, current, current.append(added, title), prepare);
  }
  return { list, browse, topics, refresh, snapshot, change, append };
}
export type MemoryLibrary = ReturnType<typeof memoryLibrary>;

export { selectContext, visibleToTask, type MemoryTask } from './context.js';

export { cleanupFindings, type Finding } from './cleanup.js';

export { MemoryFileError } from './markdown.js';

export { noteText, noteParts, noteTitle, matterOf, textProblem } from './text.js';
