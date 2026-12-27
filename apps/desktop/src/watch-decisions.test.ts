import { randomUUID } from 'node:crypto';
import { observationHit, type ObservationSubject } from '@flow/shared';
import { expect, it, vi } from 'vitest';
import { shareable, watchDecisions } from './watch-decisions';

const version = { revision: 1, digest: 'a'.repeat(64) }, watchId = randomUUID();
const hit = observationHit.parse({ version: 2, id: randomUUID(), watchId, revision: 1, eventId: randomUUID(), kind: 'repository', title: 'Ветка pay-api', shown: 'pay-api, ветка main',
  creator: 'user', expired: false, at: new Date().toISOString(), action: { kind: 'run', id: 'notes', version }, summary: 'pay-api\nПоследний коммит: tip-one', facts: { commit: 'tip-one' } });
const repository: ObservationSubject = { kind: 'repository', folder: randomUUID(), node: 'a'.repeat(32), name: 'pay-api' };

/** What the process gets as its event when the person allows the start. */
function started(closed: boolean) {
  const card = { id: hit.id, version: 1, digest: 'b'.repeat(64), status: 'applying', hit, launch: { runId: randomUUID(), rights: 'r' } };
  const enqueue = vi.fn((...args: unknown[]) => ({ args, run: { id: card.launch.runId } }));
  const decide = watchDecisions({
    notices: { get: () => card, decide: () => card, confirmed: () => card, finish: () => card }, runs: { find: () => undefined }, publications: { rights: () => 'r' },
    observations: { get: () => ({ status: 'triggered', revision: 2, action: hit.action }) },
  } as never, { get: () => ({ published: { ...version, graph: { trigger: { kind: 'manual' }, project: 'shop' } }, applied: { ...version, status: 'active' } }) } as never,
  { state: () => 'ready', enqueue } as never, () => 'owner', (_id, _owner, run) => run(() => true));
  decide('owner', { id: card.id, version: 1, digest: card.digest, decision: 'approve' }, closed);
  return enqueue.mock.calls[0]![2];
}

it('gives a started process the title and the facts, but only the news itself of a repository whose code stays inside', () => {
  expect(started(false)).toMatchObject({ source: 'watch', title: 'Ветка pay-api', facts: { commit: 'tip-one' } });
  const closed = started(true);
  expect(closed).toMatchObject({ source: 'watch', title: 'Событие наблюдения' });
  expect(JSON.stringify(closed)).not.toMatch(/pay-api|tip-one/);
});

it('keeps out of the steps of a waiting run what only the person may read', () => {
  expect(JSON.stringify(shareable(hit, repository, true))).not.toMatch(/pay-api|tip-one/);
  expect(shareable(hit, repository, false)).toEqual(hit);
  const file = shareable({ ...hit, kind: 'path', title: 'Отчёт', summary: 'Теперь: премия 100' }, { kind: 'path', pick: randomUUID(), shown: 'a.txt', type: 'file' }, false);
  expect(file).toMatchObject({ title: 'Отчёт', facts: { commit: 'tip-one' } });
  expect(file.summary).not.toContain('премия');
});
