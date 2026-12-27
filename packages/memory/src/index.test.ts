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
  expect(library.list()[0]?.entry).toEqual(note);
  appendFileSync(path(), 'Новая строка\r\n');
  expect(() => library.change(scope, written, note.id, null)).toThrow();
  const now = library.snapshot(scope);
  library.change(scope, now.revision, note.id, null);
  expect(readFileSync(path(), 'utf8')).toBe(original + '\r\nНовая строка\r\n');
  expect(library.list()).toEqual([]);
});
it('recovers the index after a partial commit and a state reset', () => {
  const library = fixture();
  library.refresh();
  library.options.fail = true;
  expect(() => library.change(scope, null, note.id, note)).toThrow('Synthetic');
  library.options.fail = false;
  expect(library.list()[0]?.entry).toEqual(note);
  expect(fixture().list()).toHaveLength(1);
  library.options.active = false;
  expect(() => library.list()).toThrow();
});
it('isolates malformed, duplicate and restricted scopes and reads team files without writing', () => {
  const library = fixture();
  const team = { kind: 'team', key: 'example' } as const;
  const example = '---\nscope: repo\nrepo: example\n---\n- Только тесты. <!-- id:m-1 src:run/PAY-241 by:developer ok:Виктор 2026-12-18 -->\n';
  writeFileSync(join(home, 'project/.flow/memory.md'), example);
  library.change(scope, null, note.id, note);
  expect(library.list()).toHaveLength(2);
  expect(() => library.change(team, library.snapshot(team).revision, 'm-1', null)).toThrow('MR');
  // A copied file does not hide the first one: it keeps the note, the copy is named.
  writeFileSync(join(home, 'memory/repos/example.md'), example);
  expect(library.browse().problems).toEqual([{ file: 'example/.flow/memory.md', reason: 'duplicate' }]);
  expect(library.list().map(row => row.entry.scope.kind).sort()).toEqual(['agent', 'repo']);
  library.options.open = false;
  expect(library.browse()).toMatchObject({ problems: [], items: [{ entry: { id: note.id } }, { entry: { id: 'm-1' }, closed: true }] });
  expect(library.list().map(row => row.entry.id)).toEqual([note.id]);
  expect(() => library.snapshot(team)).toThrow();
  writeFileSync(join(home, 'memory/people.md'), manual);
  expect(library.browse().problems).toEqual([{ file: 'memory/people.md', reason: 'area' }]);
  expect(library.list()[0]?.entry.text).toBe(note.text);
  expect(() => library.change(scope, library.snapshot(scope).revision, note.id, { ...note, text: 'restricted' })).toThrow();
});
it('reads a file written by hand and leaves out only the lines that cannot be notes, each with its reason', () => {
  const library = fixture();
  const lines = ['# Мои записи', '', '- Отчёт сдаём в пятницу.', '- Отчёт сдаём в пятницу.', '- Смотри <b>сюда</b>.', '* Это restricted.',
    '- Верно. <!-- id:m-good src:file/a by:user ok:file 2026-11-01 -->', '- Кривая. <!-- id:m-bad src:file/a by:user ok:file 2026-11-01 color:red -->',
    '- Копия. <!-- id:m-good src:file/a by:user ok:file 2026-11-01 -->', '```', '- не заметка', '```', ''];
  writeFileSync(join(home, 'memory/user.md'), lines.join('\n'));
  const user = { kind: 'user' } as const, file = 'memory/user.md';
  const { items, problems } = library.browse();
  expect(items.map(row => row.entry.text)).toEqual(['Отчёт сдаём в пятницу.', 'Отчёт сдаём в пятницу.', 'Верно.']);
  expect(items[0]!.entry).toMatchObject({ confirmedBy: 'file', source: { kind: 'file', id: 'manual', external: 'unknown' } });
  expect(problems).toEqual([{ file, line: 5, reason: 'text' }, { file, line: 6, reason: 'secret' },
    { file, line: 8, reason: 'text' }, { file, line: 9, reason: 'duplicate' }]);
  // The first write names the area for older versions, annotates what was read and changes no other line.
  const [first, second] = items.map(row => row.entry);
  library.change(user, library.snapshot(user).revision, second!.id, null);
  const saved = readFileSync(join(home, file), 'utf8').split('\n');
  expect(saved.slice(0, 5)).toEqual(['---', 'scope: user', '---', '', '# Мои записи']);
  expect(saved.filter(line => line.startsWith('- Отчёт'))).toEqual([expect.stringContaining('<!-- id:' + first!.id + ' src:file/manual')]);
  expect(saved).toEqual(expect.arrayContaining([lines[4], lines[7], '- не заметка']));
  expect(library.browse().items.map(row => row.entry.id)).toEqual([first!.id, 'm-good']);
});
it('keeps a matter with its title, in a folder older versions do not know', () => {
  const library = fixture();
  const topic = { kind: 'topic', key: 'pochta' } as const;
  const row = (id: string, text: string) => memoryEntry.parse({ ...note, id, scope: topic, text, pinned: false });
  expect([library.topics(), library.browse()]).toEqual([[], { items: [], problems: [] }]);
  library.append(topic, [row('m-1', 'Пришёл счёт.'), row('m-2', 'Ждём ответ.')], 'Почта');
  library.append(topic, [row('m-3', 'Ответили.')], 'Другое имя');
  expect(readFileSync(join(home, 'memory/topics/pochta.md'), 'utf8')).toMatch(/^---\nscope: topic\ntopic: pochta\ntitle: Почта\n---\n/);
  expect(library.topics()).toEqual([{ key: 'pochta', title: 'Почта' }]);
  expect(library.list().map(item => item.entry.text)).toEqual(['Пришёл счёт.', 'Ждём ответ.', 'Ответили.']);
  // All or nothing: a taken id, an unsafe text or too many notes write none of them.
  const before = readFileSync(join(home, 'memory/topics/pochta.md'), 'utf8');
  expect(() => library.append(topic, [row('m-4', 'Новая.'), row('m-1', 'Повтор.')])).toThrow();
  expect(() => library.append(topic, [row('m-4', 'Новая.'), row('m-5', 'restricted')])).toThrow();
  expect(() => library.append(topic, Array.from({ length: 998 }, (_, i) => row('m-n' + i, 'Запись.')))).toThrow(expect.objectContaining({ reason: 'full' }));
  expect(readFileSync(join(home, 'memory/topics/pochta.md'), 'utf8')).toBe(before);
  writeFileSync(join(home, 'memory/topics/Мой проект.md'), '- Заметка');
  expect(library.browse().problems).toEqual([{ file: 'memory/topics/Мой проект.md', reason: 'name' }]);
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
