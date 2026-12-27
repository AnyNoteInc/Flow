import assert from 'node:assert/strict';
import { testComm } from './support/comm.mjs';
import { prepareMessage } from './support/comm-workflow.mjs';
import { waiting } from './support/comm-wait.mjs';
import { tile, until } from './support/workflow.mjs';
import { choose, chosen } from './support/select.mjs';

// Exercise the documented path through the controls. Read the public API only
// for assertions, so a broken button cannot pass by way of a direct IPC call.
testComm('the guided inbox example runs from a new letter, asks before sending and resumes on a reply',
  { timeout: 185000 }, async ({ open }) => {
    const app = await open();
    const { page } = app;
    const button = name => page.getByRole('button', { name, exact: true });
    const link = name => page.getByRole('link', { name, exact: true });
    await link('Сообщения').click();
    const mail = page.getByRole('region', { name: 'Почта', exact: true });
    await mail.getByRole('button', { name: 'Подключить без загрузки' }).click();
    await mail.getByText('Сообщения ещё не загружены').waitFor();
    await link('Процессы').click();
    await page.locator('.engine-panel [data-state=ready]').waitFor({ timeout: 80000 });
    await page.getByText('Уточнить срок · учебный процесс', { exact: true }).click();
    await choose(page.locator('.message-example .flow-select'), { label: 'Почта · Стенд' });
    assert.equal(await page.getByLabel('Ждать ответа').isChecked(), true);
    await button('Создать «Уточнить срок»').click();
    await button('Проверить').click();
    await button('Опубликовать').click({ timeout: 80000 });
    const publication = page.getByRole('article', { name: 'Публикация · Уточнить срок' });
    await publication.getByText(/Сообщение · Почта · training-mail · stand/).waitFor();
    await publication.getByRole('button', { name: 'Опубликовать' }).click();
    await page.getByText('Одобрено', { exact: true }).waitFor();
    await publication.getByRole('link', { name: 'Открыть процесс' }).click();
    await tile(page, 'Запуск').getByText('По сообщению').waitFor();
    await page.getByRole('status').filter({ hasText: 'Опубликован' }).waitFor();
    assert.equal(await button('Запустить').count(), 0);
    assert.deepEqual((await app.list()).rows, []);
    await page.getByRole('link', { name: /^Входящие/ }).first().click();
    await link('Сообщения').click();
    await button('Обновить почту').click();
    const row = await until(page, async s => (await window.flow.comms.list(s)).rows.find(r => r.runId), app.session);
    await page.locator('[data-thread="'+row.id+'"]').click();
    const thread = page.getByRole('article', { name: 'Беседа' });
    await thread.getByRole('link', { name: 'Открыть связанный прогон' }).waitFor();
    const answer = thread.getByLabel('Текст ответа');
    assert.match(await answer.inputValue(), /к какому сроку вам нужен стенд/);
    assert.equal((await app.detail(row.id)).receipt, undefined);
    await button('Одобрить и отправить в учебный канал').click();
    await thread.getByRole('region', { name: 'Квитанция' }).waitFor();
    const watch = await waiting(app, row.runId);
    assert.equal(watch.target, row.id);
    await button('Получить учебный ответ').click();
    await thread.getByText('Стенд нужен в среду до десяти утра.').waitFor();
    const run = await until(page, async id => {
      const item = await window.flow.runs.get(id);
      return item.finishedAt && item;
    }, row.runId);
    assert.equal(run.status, 'completed');
    assert.equal(run.steps.at(-1).summary, 'Ответ доступен в исходной беседе.');
    assert.equal((await app.detail(row.id)).posts.filter(p => p.self).length, 1);
  }, { engine: true });

testComm('rebinding a conversation keeps the approved channel until the new draft is checked and approved',
  { timeout: 180000 }, async ({ open }) => {
    const app = await open();
    const { page } = app;
    const button = name => page.getByRole('button', { name, exact: true });
    await app.configure('mattermost');
    await app.configure('mail');
    const { id, version } = await prepareMessage(app, 'mattermost', false, {}, 120);
    await button('Изменить с Codex').click();
    await button('Проверить черновик с Codex').waitFor();
    assert.equal(await button('Запросить запуск через Codex').count(), 0);
    assert.equal(await button('Изменить').count(), 0);
    // A process with channel blocks cannot be started any other way.
    await tile(page, 'Запуск').click();
    const method = page.getByLabel('Как запускать');
    assert.equal(await chosen(method), 'message');
    await choose(method, 'manual');
    assert.equal(await chosen(method), 'message');
    const record = await page.evaluate(async ({ id, version }) => {
      const { trigger } = (await window.flow.comms.areas()).find(area => area.trigger.source === 'mail');
      const { workflows } = window.flow, { graph } = (await workflows.get(id)).draft;
      const nodes = graph.nodes.map((node, i) => i === graph.nodes.length - 1 ? { ...node, parameters: { ...node.parameters, channel: 'mail' } } : node);
      await workflows.saveDraft({ graph: { ...graph, trigger, nodes }, expected: version });
      return workflows.get(id);
    }, { id, version });
    assert.equal(record.draft.graph.nodes.at(-1).parameters.channel, 'mail');
    assert.equal(record.published.graph.trigger.source, 'mattermost');
    assert.equal(record.published.graph.nodes.at(-1).parameters.channel, 'mattermost');
    assert.equal(record.applied.digest, version.digest);
    await tile(page, 'Ответ или напоминание').getByText('Черновик · mail').waitFor();
    await button('Проверить').waitFor();
    assert.equal(await button('Опубликовать').count(), 0);
    await button('Изменить с Codex').click();
    await button('Проверить черновик с Codex').click();
    const report = page.getByRole('link', { name: 'Отчёт о проверке', exact: true });
    await report.waitFor({ timeout: 80000 });
    await report.click();
    await page.getByRole('heading', { name: 'Проверка пройдена' }).waitFor();
    assert.equal((await page.evaluate(id => window.flow.workflows.get(id), id)).applied.digest, version.digest);
    assert.equal(await page.evaluate(async () => (await window.flow.inbox.publications()).some(p => p.status === 'pending')), false);
    await page.getByRole('link', { name: 'Открыть процесс' }).click();
    await button('Опубликовать').click();
    const publication = page.locator('.publication[data-current=true]');
    await publication.getByText(/Сообщение · Почта · training-mail · stand/).waitFor();
    await publication.getByRole('button', { name: 'Опубликовать' }).click();
    await until(page, async ({ id, digest }) => {
      const found = await window.flow.workflows.get(id);
      return found.deployment === 'ready' && found.applied?.digest === digest && found.published.graph.trigger.source === 'mail';
    }, { id, digest: record.draft.digest });
    assert.deepEqual((await app.list()).rows, []);
    await app.refresh('mattermost');
    await app.refresh('mail');
    const item = await until(page, async s => (await window.flow.comms.list(s)).rows.find(row => row.runId), app.session);
    assert.equal(item.channel, 'mail');
    assert.equal((await app.detail(item.id)).receipt, undefined);
    const runs = await page.evaluate(async id => (await window.flow.runs.list()).filter(r => r.workflowId === id), id);
    assert.deepEqual(runs.map(r => r.event.source), ['mail']);
  }, { engine: true });
