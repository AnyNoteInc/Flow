import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import type { MemoryCard } from '@flow/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { proposeMailNotes } from './daily-mail-notes';
import { processMemories } from './process-memory';

let home: string;
let db: Storage;
const owner = 'a'.repeat(64);
const open = () => openStorage(home, { mode: 'replay', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'flow-daily-mail-'));
  for (const dir of ['state', 'backups', 'memory/repos', 'memory/workflows', 'memory/agents'])
    mkdirSync(join(home, dir), { recursive: true });
  db = await open();
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

function fixture() {
  const redactor = createRedactor();
  const service = processMemories(home, db, { owner: () => owner, sessionId: () => owner }, redactor, { query: vi.fn() }, vi.fn());
  const state = service.session();
  const search = (text: string) => state.page({ generation: 1, kind: 'workflow' }, text).items.map(row => row.entry);
  return { service, state, search, redactor };
}
const first = { date: '2026-12-20 23:59', sender: 'Вера Летова', subject: 'Сверка PAY-123', summary: 'До пятницы проверить расчёты.' };
const second = { ...first, date: '2026-12-19 10:00', subject: 'Релиз PAY-456', summary: 'Во вторник согласовать дату выпуска.' };
function receipt({ id, version, digest }: MemoryCard, decision: 'approve' | 'reject' | 'edit' = 'approve') {
  return { id, version, digest, decision };
}

it('keeps every mail external until reviewed and indexes approved weekly notes across restarts', async () => {
  const { service, state, search } = fixture();
  state.index.configure({ ...state.index.settings(), automatic: ['workflow'] });
  const run = randomUUID();
  const monday = { ...first, date: '2026-12-21 00:00', subject: 'Приёмка обновления' };
  expect(proposeMailNotes(service, run, [first, second, monday])).toBe(3);
  expect(readdirSync(join(home, 'memory/workflows'))).toEqual([]);
  expect(search('Вера')).toEqual([]);
  const current = (subject: string) => state.cards().find(item => item.proposal.text.includes(subject))!;
  const a = current(first.subject);
  expect(a.proposal).toMatchObject({ scope: { kind: 'workflow', key: 'daily-mail-2026-12-14' }, by: 'mail-reviewer',
    category: 'fact', source: { kind: 'run', id: run, external: 'yes', internal: false } });
  const b = current(second.subject);
  const c = current(monday.subject);
  expect(state.decide(receipt(a))).toBe('accepted');
  expect(search('2026-12-20 Вера PAY-123 пятниц')).toMatchObject([{ confirmedBy: 'user', text: a.proposal.text }]);
  expect(search('релиз')).toEqual([]);
  expect(() => state.decide(receipt(b))).toThrow('Stale decision');
  expect(state.decide(receipt(current(second.subject)))).toBe('accepted');
  expect(state.decide(receipt(c))).toBe('accepted');
  expect(state.cards()).toEqual([]);
  expect(readdirSync(join(home, 'memory/workflows')).sort()).toEqual(['daily-mail-2026-12-14.md', 'daily-mail-2026-12-21.md']);
  const file = readFileSync(join(home, 'memory/workflows/daily-mail-2026-12-14.md'), 'utf8');
  expect(file).toContain(first.summary);
  expect(file).toContain(second.summary);
  expect(file).not.toContain(monday.subject);
  db.close();
  db = await open();
  const restarted = fixture();
  expect(restarted.search('Вера')).toHaveLength(3);
  expect(proposeMailNotes(restarted.service, randomUUID(), [{ ...first, summary: 'Подтвердить расчёты на неделе.' }])).toBe(0);
});

it('deduplicates message headers after edits, rejections and changed summaries without merging other senders', () => {
  const { service, state, search } = fixture();
  const changed = { ...first, sender: 'ВЕРА  Летова', subject: 'сверка pay-123', summary: 'Новый пересказ письма.' };
  const offer = (item: typeof first) => proposeMailNotes(service, randomUUID(), [item]);
  expect(proposeMailNotes(service, randomUUID(), [first, changed])).toBe(1);
  expect(state.decide({ ...receipt(state.cards()[0]!, 'edit'), text: 'Решение по сверке согласовано.' })).toBe('pending');
  expect(offer(changed)).toBe(0);
  expect(state.decide(receipt(state.cards()[0]!))).toBe('accepted');
  expect(search('согласовано')).toHaveLength(1);
  expect(offer(changed)).toBe(0);
  const another = { ...first, sender: 'Ирина Белова' };
  expect(offer(another)).toBe(1);
  expect(state.decide(receipt(state.cards()[0]!, 'reject'))).toBe('rejected');
  expect(offer({ ...another, summary: 'Пересчитаны суммы.' })).toBe(0);
  expect(search('Белова')).toEqual([]);
  expect(offer({ ...first, date: '2026-12-20 23:58' })).toBe(1);
});

it('does not silently approve across a manual change to the mail file', () => {
  const { service, state, search } = fixture();
  proposeMailNotes(service, randomUUID(), [first, second]);
  expect(state.decide(receipt(state.cards().find(card => card.proposal.text.includes(first.subject))!))).toBe('accepted');
  const pending = state.cards()[0]!;
  const file = join(home, 'memory/workflows/daily-mail-2026-12-14.md');
  appendFileSync(file, '\n## Мои правки\n');
  expect(state.decide(receipt(pending))).toBe('conflict');
  expect(search('PAY-456')).toEqual([]);
  expect(state.decide(receipt(state.cards()[0]!))).toBe('accepted');
  expect(readFileSync(file, 'utf8')).toContain('## Мои правки');
});

it('rejects malformed or protected material before it enters the inbox', () => {
  const { service, state, redactor } = fixture();
  redactor.protect('закрытый пример');
  expect(() => proposeMailNotes(service, randomUUID(), [{ ...first, summary: 'закрытый пример' }])).toThrow();
  expect(() => proposeMailNotes(service, randomUUID(), [first, { ...second, date: '2026-02-31 13:15' }])).toThrow();
  expect(() => proposeMailNotes(service, randomUUID(), [{ ...first, summary: 'Ссылка https://example.invalid' }])).toThrow();
  expect(state.cards()).toEqual([]);
});
