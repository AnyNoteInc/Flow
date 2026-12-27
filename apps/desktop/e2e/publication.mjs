import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { createSummary, more, saved, tile } from './support/workflow.mjs';

test('a human reviews exactly one local publication with a verified report and no synthetic approval run', { timeout: 195_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-publication-'));
  let desktop, page, publish, card;
  const click = name => page.getByRole('button', { name, exact: true }).click();
  const processes = async () => {
    await page.getByRole('link', { name: 'Процессы', exact: true }).click();
    await page.getByRole('link', { name: 'Открыть схему «Утренняя сводка» · morning-digest', exact: true }).click();
  };
  const open = async () => {
    desktop = await launch(home, { engine: true });
    page = await desktop.firstWindow();
    publish = page.getByRole('button', { name: 'Опубликовать', exact: true });
    card = page.getByRole('article', { name: 'Публикация · Утренняя сводка' });
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 860, height: 600 });
  };
  try {
    await open();
    await page.getByRole('link', { name: 'Процессы', exact: true }).click();
    await page.locator('.engine-panel [data-state=ready]').waitFor({ timeout: 75_000 });
    await createSummary(page);
    assert.equal(await publish.count(), 0);
    await click('Проверить');
    await publish.click({ timeout: 80_000 });
    await card.getByText('Вручную', { exact: true }).waitFor();
    await card.getByText('#billing', { exact: true }).waitFor();
    await card.getByRole('heading', { name: 'Проверка пройдена' }).waitFor();
    // The report speaks of blocks by their names; what the process does not use is not listed.
    await card.getByText('Подробнее').click();
    await card.getByText('Ошибки Sentry → Сводка Codex → Черновик сообщения').waitFor();
    assert.equal(await card.getByText('Репозитории').count(), 0);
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
    // The page of the process leads to the decision that waits.
    await processes();
    await page.getByRole('link', { name: 'Открыть решение' }).click();
    await card.waitFor();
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
    await publish.click();
    await card.waitFor();
    await publish.click();
    await page.getByText(/Решение принято/).waitFor();
    await page.getByRole('link', { name: 'История', exact: true }).click();
    await page.getByText('Одобрено', { exact: true }).waitFor();
    await page.getByText('Отклонено', { exact: true }).waitFor();
    assert.equal((await page.evaluate(() => window.flow.runs.list())).length, 0);
    await processes();
    await click('Запустить');
    // The run opens on the same canvas and its blocks light up one by one.
    await page.locator('.workflow-tile[data-state=completed]').nth(2).waitFor({ timeout: 25_000 });
    await page.getByRole('status').filter({ hasText: /Прогон .* Завершён/ }).waitFor();
    const detail = await page.evaluate(async () => {
      const [run] = await window.flow.runs.list();
      return window.flow.runs.get(run.id);
    });
    assert.equal(detail.workflowId, 'morning-digest');
    assert.equal(detail.version.revision, 1);
    assert.deepEqual(detail.steps.map(step => step.kind), ['dispatch', 'collect', 'agent', 'compose']);
    assert.match(detail.steps[2].summary, /3 ошибки/);
    assert.ok(detail.steps[2].threadId);
    await tile(page, 'Сводка Codex').click();
    await page.getByRole('region', { name: 'Ответ в этом прогоне' }).getByText(/3 ошибки/).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Удалить блок' }).count(), 0);
    await page.getByRole('link', { name: 'Шаги и журнал' }).click();
    await page.locator('.run-detail > header [data-run=completed]').first().waitFor();
    await page.getByRole('link', { name: 'Схема', exact: true }).click();
    await page.locator('.workflow-tile[data-state=completed]').nth(2).waitFor();
    assert.equal(await page.locator('.workflow-tile[data-state=completed]').count(), 3);
    await desktop.close();
    desktop = undefined;
    await open();
    // The other request outlives the restart, although the account is known only a moment after the start.
    const waiting = await page.evaluate(async id => (await window.flow.inbox.publications()).find(item => item.id === id)?.status, second.id);
    assert.ok(waiting === undefined || waiting === 'pending', waiting);
    await processes();
    await page.getByRole('button', { name: 'Запустить', exact: true }).waitFor({ timeout: 75_000 });
    assert.equal(await page.evaluate(async id => (await window.flow.inbox.publications()).find(item => item.id === id)?.status, second.id), 'pending');
    // S8-11: settings the process does not use leave it running, those of its own role ask for a new decision.
    const deny = role => page.evaluate(async role => {
      const { settings, workflows } = window.flow;
      const { epoch, tools } = await settings.access();
      const { name } = tools.find(tool => tool.role === role && tool.selected !== 'deny' && tool.choices.includes('deny'));
      await settings.editAccess({ kind: 'tool', role, name, policy: 'deny', epoch });
      const { deployment, blocked } = await workflows.get('morning-digest');
      return { deployment, blocked };
    }, role);
    assert.deepEqual(await deny('developer'), { deployment: 'ready', blocked: undefined });
    assert.deepEqual(await deny('analyst'), { deployment: 'blocked', blocked: 'rights' });
    await page.getByText('Права процесса изменились. Подтвердите его ещё раз.').waitFor();
    assert.equal(await publish.count(), 0);
    await click('Подтвердить ещё раз');
    await page.getByText(/Настройки доступа, которыми пользуется процесс, изменились/).waitFor();
    await publish.click();
    await page.getByText(/Решение принято/).waitFor();
    await processes();
    await page.getByRole('button', { name: 'Запустить', exact: true }).waitFor({ timeout: 25_000 });
    await tile(page, 'Сводка Codex').click();
    await page.getByRole('textbox', { name: 'Инструкция' }).fill('Подготовь сводку для повторной проверки.');
    await saved(page);
    // The approved version can still be started while the edits wait for a check.
    await page.getByRole('button', { name: 'Запустить версию 1' }).waitFor();
    assert.equal(await page.evaluate(async () => (await window.flow.workflows.get('morning-digest')).draft.revision), 2);
    await page.getByRole('tab', { name: 'Прогоны' }).click();
    await page.getByRole('list', { name: 'Прогоны процесса' }).getByRole('link').first().click();
    await tile(page, 'Сводка Codex').click();
    await page.getByText('Так блок был настроен в версии 1.').waitFor();
    assert.doesNotMatch(await page.getByRole('textbox', { name: 'Инструкция' }).inputValue(), /повторной проверки/);
    await page.getByRole('link', { name: 'К процессу' }).click();
    await more(page, 'Снять с публикации');
    await page.getByRole('article', { name: 'Снятие с публикации · Утренняя сводка' }).waitFor();
    await click('Снять с публикации');
    await page.getByText(/Решение принято/).waitFor();
    await processes();
    await page.getByRole('status').filter({ hasText: 'Снят с публикации' }).waitFor();
    const refusedStart = await page.evaluate(async version => window.flow.runs.start({ workflowId: 'morning-digest', version })
      .then(() => false, () => true), detail.version);
    assert.equal(refusedStart, true);
    await more(page, 'Убрать в архив');
    await click('В архив');
    await page.getByText(/Решение принято/).waitFor();
    await processes();
    await page.getByRole('status').filter({ hasText: 'В архиве' }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Добавить блок' }).count(), 0);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
});
