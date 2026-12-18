import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { until } from './support/workflow.mjs';

test('a reviewed lesson changes the next patch, then forgetting it restores the control', { timeout: 165_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-lessons-'));
  const notes = join(home, 'memory/agents/developer.md');
  let desktop;
  try {
    desktop = await launch(home, { engine: true, sentry: true });
    const page = await desktop.firstWindow();
    const generation = await until(page, async () => (await window.flow.chat.state('main')).generation);
    const next = id => until(page, async key => (await window.flow.inbox.list({ status: 'pending' })).find(row =>
      row.content.kind === 'change' && (!key || row.runId === key)), id, 70_000);
    const decide = ({ id, version, digest }, decision, patch) =>
      page.evaluate(input => window.flow.inbox.decide(input), { id, version, digest, decision, ...(patch && { patch }) });
    const completed = id => until(page, async key => {
      const detail = await window.flow.runs.get(key);
      return detail.status === 'completed' && detail;
    }, id);
    const start = async () => (await page.evaluate(() => window.flow.runs.start({ workflowId: 'sentry-fix' }))).runId;
    const used = run => page.evaluate(args => window.flow.memory.used(args), { generation, run });
    const first = await next();
    assert.equal(first.content.issue, 'PAY-241');
    assert.equal(first.content.round, 2);
    await decide(first, 'return', 'Проверь второй запрос отдельно.');
    const revised = await next(first.runId);
    assert.equal(revised.content.round, 3);
    await decide(revised, 'approve');
    const original = await completed(first.runId);
    const review = original.steps.find(row => row.kind === 'review');
    assert.match(review.summary, /регрессионный тест/);
    assert.deepEqual(await used(first.runId), []);
    const cards = await until(page, async generation => {
      const rows = await window.flow.inbox.memory({ generation });
      return rows.length && rows;
    }, generation);
    assert.equal(cards.length, 1);
    const [{ id, version, digest, proposal, reason }] = cards;
    assert.deepEqual(proposal.scope, { kind: 'agent', key: 'developer' });
    assert.equal(proposal.source.external, 'yes');
    assert.equal(proposal.source.step, review.id);
    assert.equal(proposal.source.id, first.runId);
    assert.match(reason, /ревьюер.*комментарием/);
    await assert.rejects(access(notes), { code: 'ENOENT' });
    assert.equal(await page.evaluate(input => window.flow.inbox.decideMemory(input),
      { generation, input: { id, version, digest, decision: 'approve' } }), 'accepted');
    assert.match(await readFile(notes, 'utf8'), /Проверять повторное нажатие/);

    const second = await next(await start());
    assert.equal(second.content.round, 1);
    assert.match(second.content.report, /Учёл прошлое ревью/);
    assert.match(second.content.diff, /\+  "checkRepeatedSubmit": true/);
    const [row] = await used(second.runId);
    assert.equal(row.entry.id, 'm-' + id);
    assert.deepEqual(row.entry.source, proposal.source);
    await decide(second, 'reject');
    await completed(second.runId);
    const denied = await until(page, async generation => (await window.flow.inbox.memory({ generation }))[0], generation);
    assert.match(denied.reason, /отклонено/);
    assert.equal(await page.evaluate(input => window.flow.inbox.decideMemory(input), {
      generation, input: { id: denied.id, version: denied.version, digest: denied.digest, decision: 'reject' },
    }), 'rejected');
    await page.evaluate(input => window.flow.memory.forget(input), { generation, input: { id: row.entry.id, revision: row.revision } });
    assert.doesNotMatch(await readFile(notes, 'utf8'), /Проверять повторное нажатие/);
    const third = await next(await start());
    assert.equal(third.content.round, 2);
    assert.deepEqual(await used(third.runId), []);
    await decide(third, 'approve');
    const control = await completed(third.runId);
    assert.match(control.steps.find(row => row.kind === 'review').summary, /регрессионный тест/);
    const fourth = await next(await start()); // the previous slot has finished its cleanup
    assert.equal(fourth.content.round, 2);
    assert.deepEqual(await page.evaluate(generation => window.flow.inbox.memory({ generation }), generation), []);
    assert.deepEqual(await used(fourth.runId), []);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true });
  }
});
