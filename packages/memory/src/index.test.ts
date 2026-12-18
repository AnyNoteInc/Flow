import { appendFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryEntry, type IndexedMemory, type MemoryDocument, type MemoryScope } from '@flow/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryLibrary } from './index.js';

let home: string;
const scope = { kind: 'agent', key: 'reviewer' } as const;
const note = memoryEntry.parse({ id: 'm-review', scope, text: 'Проверять дважды.', category: 'lesson', by: 'reviewer',
  source: { kind: 'step', id: 'test', external: 'yes', internal: false }, confirmedBy: 'user',
  confirmedAt: new Date().toISOString(), pinned: true, expiresAt: null });
const path = () => join(home, 'memory/agents/reviewer.md');
const manual = '---\nscope: agent\nagent: reviewer\n---\n\n## Мой раздел\nСтрока вне списка.\n';
function fixture() {
  let rows: IndexedMemory[] = [];
  const options = {
    home, active: true, open: true, fail: false,
    sensitive: (s: string) => s.includes('restricted'),
    current: () => options.active, project: () => options.open,
    teams: () => new Map([['example', join(home, 'project')]]),
    index: { bound: () => true, list: () => rows,
      rebuild(docs: MemoryDocument[]) {
        if (options.fail) throw new Error('Synthetic index failure');
        rows = docs.flatMap(doc => doc.entries.map(entry => ({ entry, revision: doc.revision!, lastRun: null, lastUsed: null })));
      } },
  };
  return { options, ...memoryLibrary(options) };
}
beforeEach(() => {
  home = mkdtempSync(join(realpathSync(tmpdir()), 'flow-markdown-'));
  for (const name of ['memory/repos', 'memory/agents', 'memory/workflows', 'project/.flow']) mkdirSync(join(home, name), { recursive: true });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

it('preserves hand-edited Markdown, line endings and rejects stale mutations', () => {
  const library = fixture();
  const original = manual.replaceAll('\n', '\r\n');
  writeFileSync(path(), original);
  const { revision } = library.snapshot(scope);
  const written = library.change(scope, revision, note.id, note);
  expect(readFileSync(path(), 'utf8').startsWith(original)).toBe(true);
  expect(library.list().items[0]?.entry).toEqual(note);
  appendFileSync(path(), 'Новая строка\r\n');
  expect(() => library.change(scope, written, note.id, null)).toThrow();
  const now = library.snapshot(scope);
  library.change(scope, now.revision, note.id, null);
  expect(readFileSync(path(), 'utf8')).toBe(original + '\r\nНовая строка\r\n');
  expect(library.list().items).toEqual([]);
});
it('recovers the index after a partial commit and a state reset', () => {
  const library = fixture();
  library.refresh();
  library.options.fail = true;
  expect(() => library.change(scope, null, note.id, note)).toThrow('Synthetic');
  library.options.fail = false;
  expect(library.list().items[0]?.entry).toEqual(note);
  expect(fixture().list().items).toHaveLength(1);
  library.options.active = false;
  expect(() => library.list()).toThrow();
});
it('isolates malformed, duplicate and restricted scopes and reads team files without writing', () => {
  const library = fixture();
  const team = { kind: 'team', key: 'example' } as const;
  const example = '---\nscope: repo\nrepo: example\n---\n- Только тесты. <!-- id:m-1 src:run/PAY-241 by:developer ok:Виктор 2026-12-18 -->\n';
  writeFileSync(join(home, 'project/.flow/memory.md'), example);
  library.change(scope, null, note.id, note);
  expect(library.list().items).toHaveLength(2);
  expect(() => library.change(team, library.snapshot(team).revision, 'm-1', null)).toThrow('MR');
  writeFileSync(join(home, 'memory/repos/example.md'), example);
  expect(library.list().errors.sort()).toEqual(['repo:example', 'team:example']);
  expect(library.list().items).toHaveLength(1);
  library.options.open = false;
  expect(library.list().errors).toEqual([]);
  expect(() => library.snapshot(team)).toThrow();
  writeFileSync(join(home, 'memory/people.md'), 'broken');
  expect(library.list().errors).toEqual(['people']);
  expect(library.list().items[0]?.entry.text).toBe(note.text);
  expect(() => library.change(scope, library.snapshot(scope).revision, note.id, { ...note, text: 'restricted' })).toThrow();
});
it('denies forged scope IDs, hard links and replaced directories', () => {
  const library = fixture();
  expect(() => library.snapshot({ kind: 'repo', key: '../outside' } as MemoryScope)).toThrow();
  const other = join(home, 'outside');
  writeFileSync(other, manual);
  linkSync(other, path());
  expect(() => library.change(scope, null, note.id, note)).toThrow();
  rmSync(join(home, 'memory/agents'), { recursive: true });
  symlinkSync(join(home, 'project'), join(home, 'memory/agents'), 'junction');
  expect(() => library.change(scope, null, note.id, note)).toThrow();
  expect(readFileSync(other, 'utf8')).toBe(manual);
});
