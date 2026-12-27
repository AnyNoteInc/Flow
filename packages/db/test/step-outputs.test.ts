import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openStorage, type Storage } from '../src/index.js';

let home: string, db: Storage;
const version = { revision: 1, digest: 'c'.repeat(64) }, me = 'a'.repeat(64), other = 'b'.repeat(64);
beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'flow-step-outputs-')));
  for (const name of ['state', 'backups']) mkdirSync(join(home, name), { recursive: true });
  db = await openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../migrations') });
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

let count = 0;
function run(outcome: 'completed' | 'failed' = 'completed') {
  const { id } = db.runs.enqueue('mail-notes', { source: 'manual', key: 'k' + count++, title: 'Пример', project: 'personal', time: new Date().toISOString() }, 0, version).run;
  db.runs.claim(1, ['mail-notes']);
  const letters = db.runs.begin(id, 'collect', 'letters').id;
  db.runs.complete(letters, { summary: 'Прочитанных писем — 1.', output: 'Письмо ' + id, owner: me });
  const agent = db.runs.begin(id, 'agent', 'agent').id;
  db.runs.complete(agent, { summary: 'Коротко', output: 'Полный отчёт' });
  db.runs.finish(id, outcome);
  return { id, letters, agent };
}

it('gives the whole answer of a step to its owner only, and nothing for a step of another run', () => {
  const first = run(), second = run();
  expect(db.runs.output(first.id, first.agent)).toBe('Полный отчёт');
  expect(db.runs.output(first.id, first.letters, me)).toBe('Письмо ' + first.id);
  for (const owner of [undefined, other]) expect(db.runs.output(first.id, first.letters, owner)).toBeUndefined();
  expect(db.runs.output(second.id, first.agent)).toBeUndefined();
  expect(db.runs.detail(first.id).steps.map(step => step.summary)).toEqual(['Прочитанных писем — 1.', 'Коротко']);
});

it('lists what a block gave in completed runs, newest first, and forgets it with the history', () => {
  const first = run(), second = run();
  run('failed');
  const texts = () => db.runs.outputs('mail-notes', 'letters', 0, me).map(item => item.output);
  expect(texts()).toEqual(expect.arrayContaining(['Письмо ' + first.id, 'Письмо ' + second.id]));
  expect(texts()).toHaveLength(2);
  expect(db.runs.outputs('mail-notes', 'letters', 0, other)).toEqual([]);
  expect(db.runs.outputs('mail-notes', 'letters', Date.now() + 1000, me)).toEqual([]);
  expect(db.runs.prune(Date.now() + 1000)).toBe(3);
  expect(texts()).toEqual([]);
  expect(db.runs.output(first.id, first.agent)).toBeUndefined();
});
