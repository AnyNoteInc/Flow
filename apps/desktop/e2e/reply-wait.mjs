import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { connectSteps, summaryGraph } from '@flow/shared';
import { launch } from './support/launch.mjs';
import { prepareSummary, until } from './support/workflow.mjs';

async function checkStorage(root) {
  let databases = 0;
  for (const name of await readdir(root, { recursive: true })) {
    if (!/\.(db|sqlite)(-wal)?$|\.(log|jsonl)$/.test(name)) continue;
    const data = await readFile(join(root, name));
    if (name.endsWith('.db') || name.endsWith('.sqlite')) databases++;
    for (const marker of ['?signature=', 'webhook-waiting/', 'http%3A%2F%2F127.0.0.1%3A']) {
      assert.equal(data.includes(marker), false, 'Resume endpoint leaked into local storage');
    }
  }
  assert.ok(databases >= 3);
}

test('n8n pauses on MR !17 and follows exactly one reply or deadline branch, never reusing lost waits', {
  timeout: 235_000,
}, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-replies-'));
  let app, page, session;
  async function open() {
    app = await launch(home, { engine: true });
    page = await app.firstWindow();
    await page.locator('h1').waitFor();
    await page.evaluate(() => window.flow.auth.status());
    session = await page.evaluate(async () => ({ generation: (await window.flow.chat.state('main')).generation }));
  }
  const sample = action => page.evaluate(action => window.flow.connectors.sample({ source: 'gitlab', action }), action);
  const status = id => page.evaluate(id => window.flow.runs.get(id), id);
  const wait = async runId => until(page, async ({ runId, session }) => {
    const run = await window.flow.runs.get(runId);
    if (run.finishedAt) throw new Error('Failed before pause at ' + run.steps.at(-1)?.kind);
    return run.status === 'waiting' && (await window.flow.watches.list(session)).find(w => w.runId === runId);
  }, { runId, session });
  const complete = async (id, timeout = 24_000) => {
    const result = await until(page, async id => {
      const run = await window.flow.runs.get(id);
      return run.finishedAt && run;
    }, id, timeout);
    assert.equal(result.status, 'completed', 'Failure at ' + result.steps.at(-1)?.kind);
    assert.deepEqual(result.steps.map(step => step.kind), ['dispatch', 'collect', 'agent', 'wait', 'compose']);
    return result.steps.at(-1).summary;
  };
  try {
    await open();
    const graph = summaryGraph('morning-digest', 'billing-api', 'billing');
    graph.nodes.splice(2, 0, { id: 'response', type: 'wait', name: 'Ожидание ответа', position: [460, 0],
      parameters: { source: 'gitlab', target: 'mr-17', timeoutMinutes: 1 } });
    graph.nodes.at(-1).position = [700, 0];
    graph.connections = connectSteps(graph.nodes);
    const target = await prepareSummary(page, graph);
    const start = () => page.evaluate(async ({ id, version }) => (await window.flow.runs.start({ workflowId: id, version })).runId, target);
    assert.equal((await page.evaluate(input => window.flow.watches.list(input), session)).length, 0);
    await sample('reply');
    const first = await start();
    const watch = await wait(first);
    assert.equal(watch.creator, 'process');
    assert.equal(watch.target, 'mr-17');
    await assert.rejects(page.evaluate(input => window.flow.watches.update(input), { ...session, id: watch.id,
      patch: { revision: watch.revision, repeat: true } }));
    await sample('ownComment');
    assert.equal((await status(first)).status, 'waiting');
    const overview = await page.evaluate(() => window.flow.runs.overview());
    assert.equal(overview.totals.replies, 1);
    assert.equal(overview.totals.running, 0);
    assert.equal(overview.periods.filter(span => span.runId === first).at(-1).phase, 'reply');
    await checkStorage(home);
    await sample('reply');
    assert.match(await complete(first), /Ответ на MR !17 получен/);
    const cancelled = await start();
    const item = await wait(cancelled);
    await page.evaluate(input => window.flow.watches.cancel(input), { ...session, id: item.id, revision: item.revision });
    assert.equal((await status(cancelled)).status, 'cancelled');
    const timed = await start();
    await wait(timed);
    assert.match(await complete(timed, 78_000), /Напоминание/);
    const lost = await start();
    const last = await wait(lost);
    await app.close();
    app = undefined;
    await open();
    assert.equal((await status(lost)).status, 'interrupted');
    await sample('reply');
    const hits = await until(page, async session => {
      const hits = await window.flow.watches.hits(session);
      return hits.length >= 3 && hits;
    }, session);
    assert.deepEqual(hits.map(hit => hit.watchId), [last.id, hits[1].watchId, watch.id]);
    assert.equal(hits[1].expired, true);
    assert.equal(hits[1].runId, timed);
    assert.equal((await status(lost)).status, 'interrupted');
    assert.equal((await status(cancelled)).status, 'cancelled');
    await checkStorage(home);
  } finally {
    await app?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
});
