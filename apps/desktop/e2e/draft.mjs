import assert from 'node:assert/strict';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { createSummary, saved, tile } from './support/workflow.mjs';

test('the draft runs in an inactive n8n copy with a recorded Codex thread and zero deliveries', { timeout: 155_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-draft-'));
  let desktop;
  const profiles = async () => (await readdir(join(home, 'state', 'n8n'))).filter(name => name.startsWith('lab-test-'));
  try {
    desktop = await launch(home, { engine: true });
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(12_000);
    const click = name => page.getByRole('button', { name, exact: true }).click();
    await page.getByRole('link', { name: 'Процессы', exact: true }).click();
    await page.locator('.engine-panel [data-state=ready]').waitFor({ timeout: 75_000 });
    await createSummary(page);
    await tile(page, 'Сводка Codex').click();
    const prompt = page.getByRole('textbox', { name: 'Инструкция' });
    await prompt.fill('');
    // An unfinished block is not saved, and the check leads to its field.
    await page.getByRole('status').filter({ hasText: 'не сохранено' }).waitFor();
    await click('Закрыть панель');
    await click('Проверить');
    await page.getByText('Блок «Сводка Codex». Заполните это поле.').waitFor();
    assert.equal(await prompt.inputValue(), '');
    await click('Отменить');
    await saved(page);
    assert.equal((await page.evaluate(() => window.flow.workflows.get('morning-digest'))).changes.length, 1);
    await click('Проверить');
    await click('Остановить проверку');
    await page.getByText('Проверка остановлена.').waitFor();
    assert.deepEqual(await profiles(), []);
    // The recorded answers come within a frame or two, so the states of the tiles are collected as they pass.
    await page.evaluate(() => {
      const seen = window.seenStates = new Set();
      new MutationObserver(() => document.querySelectorAll('.workflow-tile[data-state]').forEach(tile => seen.add(tile.dataset.state)))
        .observe(document.body, { subtree: true, childList: true, attributes: true });
    });
    await click('Проверить');
    await page.getByRole('button', { name: 'Опубликовать', exact: true }).waitFor({ timeout: 80_000 });
    assert.equal(await page.locator('.workflow-tile[data-state=completed]').count(), 3);
    assert.deepEqual(await page.evaluate(() => [...window.seenStates].sort()), ['completed', 'running']);
    await page.getByRole('region', { name: 'Ответ в проверке' }).getByText(/За ночь в billing-api/).waitFor();
    const { report, record, current, invalid, missing, runs, deliveries } = await page.evaluate(async () => {
      const { workflows, runs, inbox } = window.flow;
      const record = await workflows.get('morning-digest');
      const { revision, digest, graph } = record.draft;
      const target = { id: graph.id, version: { revision, digest } };
      const report = await workflows.lastTest(target);
      const invalid = structuredClone(graph);
      invalid.nodes[1].type = 'n8n-nodes-base.code';
      const forbidden = await workflows.validate(invalid).then(() => false, () => true);
      const missing = await workflows.validate({ ...graph, project: 'missing' });
      const current = await workflows.test({ ...target, version: { revision: 55, digest }, testId: crypto.randomUUID() });
      return { report, record, current, invalid: forbidden, missing, runs: await runs.list(), deliveries: await inbox.drafts() };
    });
    assert.ok(report?.ok);
    assert.deepEqual(report.steps, ['source', 'analyst', 'message']);
    assert.equal(report.sent, 0);
    assert.equal(report.events, 3);
    assert.match(report.fixture, /^[a-f0-9]{64}$/);
    assert.equal(report.version.digest, record.draft.digest);
    assert.equal(record.applied, null);
    assert.equal(record.published, null);
    assert.equal(invalid, true);
    assert.deepEqual(missing, { ok: false, reason: 'missingFixture' });
    assert.deepEqual(current, { ok: false, reason: 'stale' });
    assert.deepEqual(await profiles(), []);
    assert.deepEqual(runs, []);
    assert.deepEqual(deliveries, []);
    assert.deepEqual((await readdir(join(home, 'workflows'))).filter(name => name.startsWith('morning-digest')),
      ['morning-digest.draft.json']);
    await page.reload();
    // The report of the check outlives the window: the process is one step from publishing.
    await page.getByRole('button', { name: 'Опубликовать', exact: true }).waitFor();
    const stale = await page.evaluate(async () => {
      const api = window.flow.workflows;
      const { draft: { revision, digest, graph } } = await api.get('morning-digest');
      const version = { revision, digest };
      const inFlight = api.test({ id: graph.id, version, testId: crypto.randomUUID() });
      await api.saveDraft({ graph: { ...graph, name: 'Другая сводка' }, expected: version });
      return { result: await inFlight, last: await api.lastTest({ id: graph.id, version }) };
    });
    assert.deepEqual(stale, { result: { ok: false, reason: 'stale' }, last: null });
    assert.deepEqual(await profiles(), []);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
});
