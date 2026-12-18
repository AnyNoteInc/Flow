import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { mailCard, mailDecision, mailSnapshot } from '../src/index.js';

const id = randomUUID();
const runId = randomUUID();
const createdAt = new Date().toISOString();
const ref = { id, version: 1, digest: 'a'.repeat(64) };
const scope = { kind: 'workflow', key: 'summary' };
const note = { scope, by: 'analyst', category: 'fact', text: 'Согласовать время.',
  source: { kind: 'mail', id: runId, external: 'yes', internal: false } };
const mail = { id, version: 1, createdAt, runId, step: randomUUID(), action: 'remember',
  letters: [{ id: 'a', subject: 'Встреча', digest: ref.digest }], notes: [note], preserved: [], files: [{ scope, revision: null }] };

it('permits line-only edits on a versioned mail proposal and no approval payloads', () => {
  const edit = { ...ref, decision: 'edit', texts: ['Согласовать дату.'] };
  expect(mailDecision.parse(edit)).toEqual(edit);
  for (const invalid of [{ texts: [] }, { texts: [''] }, { texts: ['password=unsafe'] }, { texts: ['one\ntwo'] },
    { decision: 'approve' }, { decision: 'reject' }, { notes: [note] }, { letters: [] }, { scope }, { owner: 'a' }])
    expect(mailDecision.safeParse({ ...edit, ...invalid }).success).toBe(false);
});

it('binds external notes, file scopes, version and time to the proposal', () => {
  const card = { ...ref, status: 'pending', createdAt, mail };
  expect(mailCard.parse(card)).toEqual(card);
  for (const patch of [{ version: 2 }, { id: randomUUID() }, { createdAt: new Date(1).toISOString() }])
    expect(mailCard.safeParse({ ...card, ...patch }).success).toBe(false);
  for (const patch of [{ action: 'trash' }, { runId: randomUUID() }, { notes: [note, note] }, { preserved: [0] }, { preserved: [1] },
    { files: [...mail.files, ...mail.files] }, { files: [{ scope: { kind: 'people' }, revision: null }] },
    { notes: [{ ...note, source: { ...note.source, external: 'no' } }] }])
    expect(mailSnapshot.safeParse({ ...mail, ...patch }).success).toBe(false);
});
