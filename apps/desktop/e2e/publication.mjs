import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';

test('a human reviews exactly one local publication with a verified report and no synthetic approval run', { timeout: 195_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-publication-'));
  let desktop, page;
  const click = name => page.getByRole('button', { name, exact: true }).click();
  const processes = async () => {
    await page.getByRole('link', { name: 'Процессы', exact: true }).click();
    await page.getByRole('link', { name: 'Открыть схему «Утренняя сводка» · morning-digest', exact: true }).click();
  };
  const open = async () => {
    desktop = await launch(home, { engine: true });
    page = await desktop.firstWindow();
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 860, height: 600 });
  };
  try {
    await open();
    await page.getByRole('link', { name: 'Процессы', exact: true }).click();
    await page.locator('.engine-panel [data-state=ready]').waitFor({ timeout: 75_000 });
    await click('Создать сводку');
    await page.getByRole('button', { name: 'Протестировать' }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'На согласование' }).count(), 0);
    await click('Протестировать');
    await page.getByText('Отправлено — 0').waitFor({ timeout: 80_000 });
    await click('На согласование');
    const card = page.getByRole('article', { name: 'Публикация · Утренняя сводка' });
    await card.getByText('Версия 1 · Вручную').waitFor();
    await card.getByText('#billing', { exact: true }).waitFor();
    await card.getByText('Узлы Code').waitFor();
    await card.getByText('Проверка пройдена · Версия 1').waitFor();
    assert.equal(await page.locator('main').evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
    const request = await page.evaluate(async () => {
      const [{ id, version, digest }] = await window.flow.inbox.publications();
      return { id, version, digest, decision: 'approve' };
    });
    const second = await page.evaluate(async () => {
      const { workflows } = window.flow;
      const { draft } = await workflows.get('morning-digest');
      const graph = { ...draft.graph, id: 'another' };
      const { revision, digest } = await workflows.saveDraft({ graph, expected: null });
      const target = { id: 'another', version: { revision, digest } };
      const result = await workflows.test({ ...target, testId: crypto.randomUUID() });
      if (!result.ok) throw new Error('Missing second test');
      return workflows.requestPublication({ ...target, action: 'publish' });
    });
    await processes();
    await click('На согласование');
    await card.getByText('billing-api · morning-digest').waitFor();
    assert.equal(await page.getByRole('article').count(), 1);
    await click('Отклонить');
    await page.getByText(/Запрос отклонён/).waitFor();
    const refused = await page.evaluate(async input => {
      const { inbox, workflows, runs } = window.flow;
      const duplicate = await inbox.decidePublication(input).then(() => false, () => true);
      return { duplicate, record: await workflows.get('morning-digest'), runs: await runs.list(), reviews: await inbox.publications() };
    }, request);
    assert.equal(refused.duplicate, true);
    assert.equal(refused.record.applied, null);
    assert.equal(refused.record.draft.revision, 1);
    assert.deepEqual(refused.runs, []);
    assert.equal(refused.reviews.find(item => item.id === request.id).status, 'rejected');
    assert.equal(refused.reviews.find(item => item.id === second.id).status, 'pending');
    await processes();
    await click('На согласование');
    await click('Опубликовать');
    await page.getByText(/Решение принято/).waitFor();
    await page.getByRole('link', { name: 'История', exact: true }).click();
    await page.getByText('Одобрено', { exact: true }).waitFor();
    await page.getByText('Отклонено', { exact: true }).waitFor();
    assert.equal((await page.evaluate(() => window.flow.runs.list())).length, 0);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
});
