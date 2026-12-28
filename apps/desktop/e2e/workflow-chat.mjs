import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';

test('recorded conversations use scoped MCP tools to draft, revise, test and approve a summary', { timeout: 240_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-conversation-'));
  let desktop;
  try {
    desktop = await launch(home, { engine: true });
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(14_000);
    const button = name => page.getByRole('button', { name, exact: true });
    const link = name => page.getByRole('link', { name, exact: true });
    const report = link('Отчёт о проверке');
    const review = link('Решение во «Входящих»');
    const chat = () => link('Чат').click();
    const ask = async prompt => {
      const count = (await page.evaluate(() => window.flow.chat.state('main'))).messages.length;
      await button(prompt).click();
      await button('Отправить сообщение').click();
      await page.locator('.chat-shell article').nth(count + 1).or(page.locator('.chat-shell [role=alert]')).first()
        .waitFor({ timeout: 120_000 });
      const data = await page.evaluate(() => window.flow.chat.state('main'));
      assert.equal(data.busy, false);
      assert.equal(data.error, undefined);
      assert.equal(data.messages.at(-2).text, prompt);
      assert.equal(data.messages.at(-1).role, 'assistant');

      assert.deepEqual(data.messages.at(-1).links.map(item => item.kind), ['draft', 'test', 'decision']);
    };
    await link('Процессы').click();
    await page.locator('.engine-panel [data-state=ready]').waitFor({ timeout: 80_000 });
    await chat();
    await ask('Подготовь сводку по billing-api');
    await review.click();
    await button('Отклонить').click();
    await page.getByText(/Запрос отклонён/).waitFor();
    const workflowId = await page.evaluate(async () => (await window.flow.chat.state('main')).messages.at(-1).links[0].id);
    const read = () => page.evaluate(id => window.flow.workflows.get(id), workflowId);
    assert.equal((await read()).applied, null);
    await chat();
    await ask('Сделай сводку короче');
    const current = await read();
    assert.equal(current.draft.revision, 2);
    assert.equal(current.changes[0].actor.by, 'thread');
    assert.equal(current.changes[0].actor.origin, current.changes[1].actor.origin);
    assert.deepEqual(current.changes.map(row => row.actor.tool), ['workflow_update', 'workflow_create']);
    await report.first().click();
    await page.getByRole('heading', { name: 'Проверка пройдена' }).waitFor();
    await page.getByText('Подробнее').click();
    await page.getByText(/· Версия 1$/).waitFor();
    await chat();
    await review.last().click();
    await button('Опубликовать').click();
    await page.getByText(/Решение принято/).waitFor();
    assert.equal((await read()).applied.revision, 2);
    await link('Открыть процесс').click();
    await button('Запустить').waitFor();
    await button('Изменить с Codex').click();
    await button('Изменить').click();
    await page.locator('.workflow-help .workflow-links, .workflow-help [role=alert]').first().waitFor({ timeout: 85_000 });
    assert.equal(await page.locator('.workflow-help .workflow-links').count(), 1);
    const card = await page.evaluate(async () => (await window.flow.inbox.publications()).find(item => item.status === 'pending'));
    assert.equal(card.content.workflowId, workflowId);
    assert.equal(card.content.version.revision, 3);
    assert.equal(card.content.agents.length, 2);
    assert.notEqual(card.content.requester.origin, current.changes[0].actor.origin);
    assert.equal((await read()).applied.revision, 2);
    const stale = await page.evaluate(async target => {
      const api = window.flow;
      const { generation } = await api.chat.state('main');
      await api.auth.signOut({ pendingOnly: false });
      await api.auth.signIn({ method: 'chatgpt' });
      return api.workflows.assist({ ...target, generation, text: 'Сделай сводку короче' }).then(() => false, () => true);
    }, { id: workflowId, version: card.content.version });
    assert.equal(stale, true);
    await desktop.close();
    desktop = undefined;
    const folder = join(home, 'logs/sessions');
    const log = await readFile(join(folder, (await readdir(folder))[0]), 'utf8');
    assert.match(log, /mcp\.completed/);
    assert.match(log, /workflow_test/);
    assert.doesNotMatch(log, /grantToken|x-flow-lease|Подготовь сводку|Сделай сводку короче|Собери ночные ошибки/);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
});
