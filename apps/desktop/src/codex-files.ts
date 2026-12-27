import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { memoryFolder, memoryOwnership, processMemoryFolder } from '@flow/config';
import type { Redactor } from '@flow/logging';
import { readMemoryFile } from '@flow/memory';
import { excerptOf, privateKeyPattern, relevance, searchable, searchTerms, type CodexFiles, type CodexHits, type CodexStore, type ProcessMemoryAccount } from '@flow/shared';
import type { Handlers } from './gateway';

interface Options {
  home: string;
  replay: boolean;
  redactor: Redactor;
  owner(generation: number): string | undefined;
  /** The sign-in of the processes' own Codex: only the host can tell whose memory it is (S6-15). */
  processes(): Promise<ProcessMemoryAccount>;
  open(path: string): Promise<string>;
}
type State = CodexFiles['stores'][number]['state'];
type File = CodexFiles['stores'][number]['files'][number] & { full: string };
const stores = ['chat', 'processes'] as const;
const maximum = { files: 500, depth: 4, size: 1_048_576 };

/**
 * What Codex remembered by itself (S8-09). The app-server has no request that lists it, so the core shows the files as
 * they are and never changes them. A path from the window only picks a file of the listing: it is compared, never opened.
 */
export function codexMemoryFiles({ home: profile, replay, redactor, owner, processes, open }: Options): Handlers {
  const home = realpathSync(profile);
  function folders(store: CodexStore, user: string) {
    if (replay) return store === 'chat' ? [{ name: '', path: memoryFolder(home, user) }] : [];
    const codex = join(home, 'state', store === 'chat' ? 'codex' : 'codex-runs');
    // Codex moved its memory once; an older profile may still hold both.
    return ['memories_v2', 'memories'].map(name => ({ name, path: join(codex, name) }));
  }
  function list(store: CodexStore, user: string) {
    const files: File[] = [];
    function walk(path: string, name: string, depth: number) {
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (!info?.isDirectory() || realpathSync(path) !== path) return;
      for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
        // Codex keeps the folder in a Git repository of its own.
        if (entry.name.startsWith('.') || files.length >= maximum.files) continue;
        const full = join(path, entry.name), shown = name ? name + '/' + entry.name : entry.name;
        if (entry.isDirectory() && depth < maximum.depth) walk(full, shown, depth + 1);
        if (!entry.isFile() || !entry.name.endsWith('.md') || shown.length > 500 || redactor.containsSecret(shown)) continue;
        const { size, mtime, nlink } = lstatSync(full);
        if (size <= maximum.size && nlink === 1) files.push({ path: shown, size, changedAt: mtime.toISOString(), full });
      }
    }
    for (const { name, path } of folders(store, user)) walk(path, name, 1);
    const main = (path: string) => /(^|\/)(memory_summary|MEMORY)\.md$/.test(path);
    return files.sort((a, b) => Number(main(b.path)) - Number(main(a.path)) || b.changedAt.localeCompare(a.changedAt));
  }
  async function store(id: CodexStore, generation: number): Promise<{ state: State; files: File[] }> {
    const closed = (state: State) => ({ state, files: [] });
    const user = owner(generation);
    if (!user) return closed('signedOut');
    if (id === 'chat' && !replay && !memoryOwnership(home, user)) return closed('otherAccount');
    const files = list(id, user);
    // An empty store needs no second app-server only to say whose it is.
    if (id === 'processes' && files.length) {
      const state = await processes();
      if (state !== 'ready') return closed(state === 'signedOut' || state === 'pending' ? 'signedOut' : state === 'unavailable' ? state : 'otherAccount');
      if (owner(generation) !== user) return closed('signedOut');
    }
    return { state: 'ready', files };
  }
  /** Without the secrets the application knows or recognizes; the other lines stay as Codex wrote them. */
  function clean(text: string) {
    if (!redactor.containsSecret(text)) return text;
    return text.replace(new RegExp(privateKeyPattern.source, 'g'), '[скрыто]').split('\n').map(line => redactor.text(line, maximum.size)).join('\n');
  }
  const read = (file: File) => { const data = readMemoryFile(file.full); return data && { ...data, text: clean(data.text) }; };
  return {
    'memory.codex.files': async ({ generation }) => ({
      stores: await Promise.all(stores.map(async id => {
        const { state, files } = await store(id, generation);
        return { store: id, state, files: files.map(({ path, size, changedAt }) => ({ path, size, changedAt })) };
      })),
    }),
    'memory.codex.read': async ({ generation, store: id, path }) => {
      const { state, files } = await store(id, generation);
      if (state !== 'ready') return { ok: false, reason: 'closed' };
      const file = files.find(item => item.path === path);
      try {
        const data = file && read(file);
        return data ? { ok: true, text: data.text, changedAt: data.written.toISOString() } : { ok: false, reason: 'gone' };
      } catch { return { ok: false, reason: 'unreadable' }; }
    },
    'memory.codex.search': async ({ generation, text }) => {
      const terms = searchTerms(text);
      if (!terms.length) return [];
      const lines: (CodexHits[number] & { content: string })[] = [];
      for (const id of stores) for (const file of (await store(id, generation)).files) {
        try {
          read(file)?.text.split('\n').forEach((line, i) => {
            if (line.trim()) lines.push({ store: id, path: file.path, line: i + 1, fragment: line.trim(), content: searchable(line) });
          });
        } catch { /* A file that Codex is writing right now is found the next time. */ }
      }
      const scores = relevance(lines.map(line => line.content), terms), perFile = new Map<string, number>();
      return lines.map((line, i) => ({ line, score: scores[i]! })).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score)
        .filter(({ line: { store, path } }) => {
          const key = store + ':' + path, count = (perFile.get(key) ?? 0) + 1;
          perFile.set(key, count);
          return count <= 3;
        }).slice(0, 30).map(({ line: { store, path, line, fragment } }) => ({ store, path, line, fragment: excerptOf(fragment, text) }));
    },
    'memory.openFolder': async ({ generation, place }) => {
      const user = owner(generation);
      if (!user || (place !== 'flow' && (await store(place, generation)).state !== 'ready')) throw new Error('Папка недоступна.');
      const path = place === 'flow' ? join(home, 'memory') : place === 'processes' ? processMemoryFolder(home) : memoryFolder(home, replay ? user : undefined);
      if (await open(path)) throw new Error('Папка недоступна.');
      return null;
    },
  };
}
