import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { prepareSummary, until } from './support/workflow.mjs';
import { choose } from './support/select.mjs';

test('read-only references, private archives, chat-trigger admission and durable route', { timeout: 210_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-routes-'));
  let desktop;
  try {
    desktop = await launch(home, { engine: true });
    let page = await desktop.firstWindow();
    page.setDefaultTimeout(12_000);
    const target = await prepareSummary(page, { trigger: { kind: 'chat' } });
    const button = name => page.getByRole('button', { name, exact: true });
    const select = () => page.getByRole('combobox', { name: 'Маршрут чата' });
    const open = () => page.getByRole('link', { name: 'Обзор', exact: true }).click();
    const state = () => page.evaluate(() => window.flow.chat.state('main'));
    const history = () => page.evaluate(async () => {
      const { threadId, generation } = await window.flow.chat.state('main');
      return window.flow.chat.history({ threadId, generation });
    });
    await open();
    await choose(select(), 'question');
    const question = 'Почему возврат не проходит после удаления заказа?';
    await button(question).click();
    const initial = await state();
    assert.equal(initial.memoryEnabled, false);
    await assert.rejects(page.evaluate(generation => window.flow.chat.send({
      threadId: 'main', generation, text: 'Измени файл ../../outside',
    }), initial.generation));
    await button('Отправить сообщение').click();
    await button('src/RefundService.ts · строка 4').click();
    await page.locator('.chat-citation code[data-focus=true]').filter({ hasText: 'paymentId' }).waitFor();
    await assert.rejects(page.evaluate(generation => window.flow.chat.excerpt({
      threadId: 'main', generation, citation: { file: '../outside', line: 1 },
    }), initial.generation));
    const first = (await history())[0];
    assert.equal(first.title, question);
    await choose(select(), [target.id, target.version.revision, target.version.digest].join(':'));
    await button('Собери сводку за ночь').waitFor();
    const { generation, route } = await state();
    assert.deepEqual(route, { kind: 'process', ...target });
    const msg = { threadId: 'main', generation, requestId: randomUUID(), text: 'Тестовая сводка за ночь' };
    await page.evaluate(input => Promise.all([window.flow.chat.send(input), window.flow.chat.send(input)]), msg);
    await assert.rejects(page.evaluate(input => window.flow.chat.send({ ...input, text: 'Подмена' }), msg));
    assert.equal((await state()).messages.length, 2);
    const runId = (await state()).messages[1].links[0].runId;
    const run = await until(page, async id => {
      const current = await window.flow.runs.get(id);
      return current.finishedAt && current;
    }, runId, 40_000);
    assert.equal(run.status, 'completed');
    assert.equal(run.event.title, 'Сообщение из чата');
    assert.equal((await page.evaluate(() => window.flow.runs.list())).filter(item => item.event.source === 'chat').length, 1);
    await page.locator('.chat-run li').filter({ hasText: 'Агент Codex' }).first().waitFor();
    await page.getByRole('link', { name: 'Открыть прогон', exact: true }).waitFor();
    assert.equal(await button('Собери сводку за ночь').count(), 0);
    await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill('Прерви вторую сводку');
    await button('Отправить сообщение').click();
    await button('Остановить прогон').click();
    await page.locator('.chat-run [data-run=cancelled]').waitFor();
    assert.deepEqual((await state()).route, route);
    // An earlier session opens in place, with its references, and the later one is still there.
    const sessions = page.getByRole('region', { name: 'Сессии' });
    await sessions.getByRole('button', { name: new RegExp('^' + question.slice(0, 30)) }).click();
    await button('src/CancelService.ts · строка 4').waitFor();
    assert.deepEqual((await state()).route, { kind: 'question' });
    await sessions.getByRole('button', { name: /^Тестовая сводка за ночь/ }).click();
    await page.locator('.chat-run [data-run=cancelled]').waitFor();
    msg.generation = (await state()).generation;
    // Losing the session revokes admissions even if the same owner returns immediately.
    const interrupted = await page.evaluate(async input => {
      const api = window.flow;
      await api.chat.send(input);
      const id = (await api.chat.state('main')).messages.at(-1).links[0].runId;
      for (let i = 0; i < 2; i++) {
        await api.auth.signOut({ pendingOnly: false });
        await api.auth.signIn({ method: 'chatgpt' });
      }
      return api.runs.get(id);
    }, { ...msg, requestId: randomUUID() });
    assert.equal(interrupted.status, 'cancelled');
    assert.deepEqual((await state()).route, route);
    await page.evaluate(async target => {
      const { workflows, inbox } = window.flow;
      const { id } = await workflows.requestPublication({ ...target, action: 'unpublish' });
      const card = (await inbox.publications()).find(item => item.id === id);
      await inbox.decidePublication({ id, version: card.version, digest: card.digest, decision: 'approve' });
    }, target);
    const current = await state();
    await assert.rejects(page.evaluate(input => window.flow.chat.send(input), { ...msg, generation: current.generation, requestId: randomUUID() }));
    assert.deepEqual((await state()).route, route);
    await desktop.close();
    desktop = await launch(home);
    page = await desktop.firstWindow();
    page.setDefaultTimeout(12_000);
    await open();
    await select().waitFor();
    assert.deepEqual((await state()).route, route);
    assert.equal((await history()).length, 2);
    await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill('Черновик первого владельца');
    await page.evaluate(async () => {
      await window.flow.auth.signOut({ pendingOnly: false });
      await window.flow.auth.signIn({ method: 'chatgpt' });
    });
    await select().waitFor();
    assert.deepEqual((await state()).route, { kind: 'personal' });
    assert.equal(await page.getByRole('textbox', { name: 'Сообщение', exact: true }).inputValue(), '');
    assert.deepEqual(await history(), []);
    await assert.rejects(page.evaluate(async id => {
      const { generation } = await window.flow.chat.state('main');
      return window.flow.chat.archive({ id, threadId: 'main', generation });
    }, first.id));
    await desktop.close();
    desktop = await launch(home);
    page = await desktop.firstWindow();
    await open();
    await select().waitFor();
    assert.deepEqual(await history(), []);
    await page.evaluate(() => window.flow.auth.signOut({ pendingOnly: false }));
    await desktop.close();
    desktop = await launch(home);
    page = await desktop.firstWindow();
    await open();
    await page.getByText('Чтобы начать разговор, подключите Codex.').waitFor();
    assert.equal((await page.evaluate(() => window.flow.auth.status())).available, false);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
});
