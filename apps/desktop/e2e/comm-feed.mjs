import assert from 'node:assert/strict';
import test from 'node:test';
import { until } from './support/workflow.mjs';
import { exerciseComm } from './support/comm.mjs';

test('a real utility process recovers a websocket interruption without duplicating history', { timeout: 60000 },
  () => exerciseComm(async ({ open }) => {
    const { list, detail, refresh, session, configure, page, decide } = await open();
    assert.equal((await list()).rows.length, 0);
    await assert.rejects(list({ generation: session.generation + 1 }));
    await assert.rejects(refresh());
    await configure();
    await refresh();
    const first = await until(page, async s => {
      const current = await window.flow.comms.list(s);
      return !current.rows.some(r => r.status === 'analyzing') && current;
    }, session);
    assert.deepEqual(first.rows.map(row => row.status).sort(), ['draft','info','manual']);
    assert.equal(first.pending, 2);
    assert.equal(first.counts.mattermost, 3);
    const root = await detail(first.rows.find(r => r.author === 'Олег').id);
    assert.deepEqual(root.posts.map(p => p.externalId), ['m01', 'm02']);
    assert.equal(root.posts.at(-1).kind, 'mention');
    assert.equal(root.analysis.workflow, 'sentry-fix');
    assert.ok(root.draft.includes('Исправление'));
    const direct = await detail(first.rows.find(r => r.author === 'Анна').id);
    assert.equal(direct.target.space, 'direct');
    await refresh();
    assert.deepEqual((await list()).rows.map(r => r.id).sort(), first.rows.map(r => r.id).sort());
    const duplicate = await Promise.allSettled([decide(direct, 'reject'), decide(direct, 'reject')]);
    assert.equal(duplicate.filter(v => v.status === 'fulfilled').length, 1);
    assert.equal((await detail(direct.id)).status, 'rejected');
    assert.equal((await list()).pending, 1);
    await configure('mattermost', false);
    await assert.rejects(refresh());
    await assert.rejects(detail(root.id));
    assert.equal((await list()).rows.length, 0);
    await configure();
    assert.notEqual((await detail(root.id)).digest, root.digest);
    await assert.rejects(decide(root, 'approve'));
  }));

test('only a saved and approved version reaches the local recipient once', { timeout: 60000 },
  () => exerciseComm(async ({ open }) => {
    const { page, session, configure, refresh, detail, decide } = await open();
    await configure();
    await refresh();
    const initial = await until(page, async s => (await window.flow.comms.list(s)).rows.find(r => r.status === 'draft'), session);
    const text = 'Повторную оплату исправили. Осталось сверить сумму.';
    await decide(initial, 'edit', { text });
    await assert.rejects(decide(initial, 'approve'));
    const next = await detail(initial.id);
    assert.equal(next.receipt, undefined);
    const attempts = await Promise.allSettled([decide(next, 'approve'), decide(next, 'approve')]);
    assert.equal(attempts.filter(a => a.status === 'fulfilled').length, 1);
    const result = await detail(initial.id);
    assert.equal(result.status, 'sent');
    assert.equal(result.receipt.digest, next.digest);
    assert.deepEqual(result.receipt.target, next.target);
    assert.deepEqual(result.posts.filter(p => p.self).map(p => p.text), [text]);
    const reopened = await open();
    await reopened.refresh();
    assert.deepEqual((await reopened.detail(initial.id)).receipt, result.receipt);
  }));
