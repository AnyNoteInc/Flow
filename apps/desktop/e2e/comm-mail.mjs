import assert from 'node:assert/strict';
import test from 'node:test';
import { exerciseComm } from './support/comm.mjs';
import { until } from './support/workflow.mjs';

test('mail backfill preserves three separate chains and quarantines attachment content', { timeout: 60000 },
  () => exerciseComm(async ({ open }) => {
    const { page, session, configure, refresh, detail, list } = await open();
    await configure('mail');
    await refresh('mail');
    const state = await until(page, async s => {
      const current = await window.flow.comms.list(s);
      return current.rows.length === 3 && !current.rows.some(r => r.status === 'analyzing') && current;
    }, session);
    assert.deepEqual(state.rows.map(row => row.status).sort(), ['draft','info','manual']);
    assert.deepEqual(state.counts, { mattermost: 0, telegram: 0, mail: 3 });
    const row = state.rows.find(row => row.status === 'draft');
    const thread = await detail(row.id);
    assert.deepEqual(thread.posts.map(p => p.externalId), ['thread-1@example.invalid', 'thread-2@example.invalid']);
    assert.equal(thread.target.recipient,'support@example.invalid');
    assert.equal(thread.target.from,'vera@example.invalid');
    const manual = await detail(state.rows.find(r => r.status === 'manual').id);
    assert.equal(manual.analysis,undefined);
    assert.ok(!JSON.stringify(manual).includes('Учебное вложение'));
    await refresh('mail');
    assert.deepEqual(await list(),state);
  }));
