import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { companyPackage } from './support/company-package.mjs';
import { launchCompany } from './support/launch.mjs';
import { answerDialogs, httpServer, programFile } from './support/mcp-server.mjs';
import { openTab } from './support/navigate.mjs';
import { choose } from './support/select.mjs';
import { publishNotes } from './support/publish-notes.mjs';
import { until } from './support/workflow.mjs';

const menu = async (page, card, name) => {
  await card.getByRole('button', { name: 'Ещё' }).click();
  await page.getByRole('menuitem', { name }).click();
};

test('outside the training profile a pasted server is added with its key, connected and never shows the key again',
  { timeout: 120_000 }, async () => {
    const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-mcpservers-'));
    const server = await httpServer({ key: 'demo-value-7391' });
    let app;
    try {
      app = await launchCompany(home, await companyPackage());
      const page = await app.firstWindow();
      page.setDefaultTimeout(25_000);
      await openTab(page, 'Расширения', 'MCP-серверы');
      await answerDialogs(app, 1);
      await page.getByRole('button', { name: 'Добавить сервер' }).click();
      const dialog = page.getByRole('dialog', { name: 'Добавить сервер' });
      const text = dialog.getByRole('textbox', { name: 'Адрес, команда или настройки сервера' });
      await text.fill('http://docs.example.test/mcp');
      await dialog.getByRole('button', { name: 'Далее' }).click();
      await dialog.getByRole('alert').getByText(/нужен https/).waitFor();
      await text.fill(JSON.stringify({ mcpServers: { tracker: { url: server.url, headers: { 'X-Api-Key': 'demo-value-7391' } } } }));
      await dialog.getByRole('button', { name: 'Далее' }).click();
      await dialog.getByText(server.url).waitFor();
      await dialog.getByRole('textbox', { name: 'Имя сервера tracker' }).fill('Задачи');
      await dialog.getByRole('button', { name: 'Добавить', exact: true }).click();
      const card = page.getByRole('article', { name: 'Сервер Задачи' });
      await card.getByText('Включён', { exact: true }).waitFor();
      await card.getByRole('combobox', { name: 'Прочитать обращение' }).waitFor();
      const list = await page.evaluate(async () => window.flow.mcp.list({ generation: (await window.flow.chat.state('main')).generation }));
      assert.equal(list.items.length, 1);
      assert.deepEqual(list.items[0].keys, [{ label: 'X-Api-Key', saved: true }]);
      const [file] = await readdir(join(home, 'mcp'));
      const written = await readFile(join(home, 'mcp', file), 'utf8');
      assert.match(written, /\$\{secret:X-Api-Key\}/);
      const asked = await app.evaluate(() => globalThis.questions);
      assert.equal(asked.length, 1);
      assert.ok(asked[0].includes(server.url));
      for (const place of [JSON.stringify(list), written, JSON.stringify(asked), await page.locator('main').innerText()]) assert.ok(!place.includes('demo-value'));
      assert.ok(server.requests.some(item => item.method === 'tools/list'));
      await server.close();
      await menu(page, card, 'Проверить связь');
      await card.getByRole('alert').getByText(/Сервер не отвечает/).waitFor();
      await card.getByRole('button', { name: 'Повторить' }).waitFor();
      await menu(page, card, 'Выключить');
      await card.getByText('Выключен', { exact: true }).waitFor();
    } finally {
      await app?.close();
      await server.close();
      await rm(home, { recursive: true, force: true, maxRetries: 3 });
    }
  });

test('an ordinary chat reads through a server at once and changes something there only after the decision, exactly once',
  { timeout: 120_000 }, async () => {
    const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-mcpchat-'));
    const notes = join(home, 'notes.jsonl');
    let app;
    try {
      await mkdir(join(home, 'mcp'));
      app = await launchCompany(home, await companyPackage());
      const page = await app.firstWindow();
      page.setDefaultTimeout(25_000);
      const say = async text => {
        await page.getByRole('textbox', { name: 'Сообщение' }).fill(text);
        await page.getByRole('button', { name: 'Отправить сообщение' }).click();
      };
      const log = page.getByRole('log', { name: 'Сообщения чата' });
      await page.getByRole('link', { name: 'Чат', exact: true }).click();
      await say('Привет');
      await log.getByText('Готово.').waitFor();
      // Switched on in the middle of the session: the next message of the same session has it.
      await answerDialogs(app, 1);
      await writeFile(join(home, 'mcp/docs.toml'), programFile('Задачи', '--notes', notes));
      await openTab(page, 'Расширения', 'MCP-серверы');
      const server = page.getByRole('article', { name: 'Сервер Задачи' });
      await server.getByRole('button', { name: 'Включить', exact: true }).click();
      await server.getByText('Включён', { exact: true }).waitFor();
      await page.getByRole('link', { name: 'Чат', exact: true }).click();
      await say('Найди PAY-241 и оставь комментарий');
      await log.getByText('Нашёл PAY-241. Комментарий ждёт вашего решения.').waitFor();
      const card = log.getByRole('article', { name: 'Разрешение инструмента' });
      await card.getByText('Проверить повторное нажатие').waitFor();
      await assert.rejects(readFile(notes), { code: 'ENOENT' });
      await card.getByRole('button', { name: 'Разрешить один раз' }).click();
      await log.getByText('Комментарий к PAY-241 добавлен.').waitFor();
      await log.getByText(/^Выполнено: «add_comment» на сервере «Задачи»/).waitFor();
      assert.equal(await card.count(), 0);
      const made = (await readFile(notes, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      assert.equal(made.length, 1);
      assert.ok(JSON.stringify(made[0]).includes('Проверить повторное нажатие'));
      // The second call is refused: nothing leaves and the agent does not go on by itself.
      await say('Найди PAY-241 ещё раз');
      await card.getByRole('button', { name: 'Отклонить' }).click();
      await log.getByText('Отклонено: «add_comment» на сервере «Задачи».').waitFor();
      assert.equal((await readFile(notes, 'utf8')).trim().split('\n').length, 1);

      // The service of the connections dies. It starts again by itself, and the next message has the server.
      const gateway = () => app.evaluate(({ app }) => app.getAppMetrics().find(item => item.name === 'Flow MCP')?.pid);
      const lost = await gateway();
      process.kill(lost, 'SIGKILL');
      for (let at = Date.now(); [lost, undefined].includes(await gateway());) { assert.ok(Date.now() - at < 20_000); await new Promise(resolve => setTimeout(resolve, 200)); }
      await say('Найди PAY-241 после сбоя');
      await card.getByRole('button', { name: 'Отклонить' }).click();
      await log.getByText('Отклонено: «add_comment» на сервере «Задачи».').nth(1).waitFor();

      // The right on the page of the server holds from the next message on: the tool is not there any more.
      await openTab(page, 'Расширения', 'MCP-серверы');
      await choose(server.getByRole('combobox', { name: 'add_comment' }), 'deny');
      await until(page, async () => (await window.flow.mcp.permissions({ generation: (await window.flow.chat.state('main')).generation })).entries
        .filter(row => row.tool === 'add_comment').every(row => row.selected === 'deny'));
      await page.getByRole('link', { name: 'Чат', exact: true }).click();
      await say('Найди PAY-241 без права');
      await log.getByText('Нашёл PAY-241. Комментировать нельзя.').waitFor();
      assert.equal(await card.count(), 0);
      assert.equal((await readFile(notes, 'utf8')).trim().split('\n').length, 1);
    } finally {
      await app?.close();
      await rm(home, { recursive: true, force: true, maxRetries: 3 });
    }
  });

test('the servers of an older profile are switched on with one press, after windows with every command and address',
  { timeout: 120_000 }, async () => {
    const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-mcpold-'));
    const keyed = await httpServer({ key: 'demo-value-7391' }), signed = await httpServer({ signIn: true });
    const http = (name, url) => `[mcp_servers.${JSON.stringify(name)}]\nurl = "${url}"\n`;
    let app;
    try {
      await mkdir(join(home, 'mcp'));
      const put = (file, text) => writeFile(join(home, 'mcp', file), text);
      await put('docs.toml', programFile('Документы'));
      await put('off.toml', programFile('Архив', '--collection', 'catalog') + 'enabled = false\n');
      await put('tasks.toml', http('Задачи', keyed.url));
      await put('metrics.toml', http('Метрики', signed.url));
      await put('gone.toml', '[mcp_servers."Черновики"]\ncommand = "flow-no-such-program"\n');
      await put('broken.toml', '[mcp_servers.x\n');
      app = await launchCompany(home, await companyPackage());
      const page = await app.firstWindow();
      page.setDefaultTimeout(25_000);
      await openTab(page, 'Расширения', 'MCP-серверы');
      await page.getByRole('alert').filter({ hasText: 'mcp/broken.toml' }).waitFor();
      const open = async name => {
        await page.getByRole('listbox', { name: 'Серверы' }).getByRole('option', { name: new RegExp('^' + name) }).click();
        return page.getByRole('article', { name: 'Сервер ' + name });
      };
      const state = (card, text) => card.locator('header').getByText(text, { exact: true }).waitFor();
      // Declined: nothing has started and nothing is on.
      await answerDialogs(app, 0);
      const all = page.getByRole('button', { name: 'Включить все' });
      await all.click();
      await until(page, () => !document.body.innerText.includes('Включаем…'));
      assert.deepEqual(await page.evaluate(async () => (await window.flow.mcp.list({ generation: (await window.flow.chat.state('main')).generation })).items.map(item => item.agreed)), Array(5).fill(false));
      assert.deepEqual([keyed.requests, signed.requests], [[], []]);
      await answerDialogs(app, 1);
      await all.click();
      let card = await open('Документы');
      await state(card, 'Включён');
      // The first window was declined. The four servers then take as many as can be read without a cut, each server whole in one of them.
      const asked = (await app.evaluate(() => globalThis.questions)).slice(1);
      assert.equal(asked.reduce((sum, text) => sum + Number(/Включить серверы \((\d+)\)\?/.exec(text)?.[1] ?? 1), 0), 4);
      if (asked.length > 1) asked.forEach((text, index) => assert.ok(text.includes('Часть ' + (index + 1) + ' из ' + asked.length)));
      for (const parts of [['Задачи', keyed.url], ['Метрики', signed.url], ['Документы', process.execPath], ['Архив', '--collection catalog', process.execPath]])
        assert.equal(asked.filter(text => parts.every(part => text.includes(part))).length, 1, parts[0]);
      assert.ok(!asked.join().includes('flow-no-such-program'));
      await all.waitFor({ state: 'detached' });
      await state(await open('Архив'), 'Включён');
      card = await open('Черновики');
      await card.getByRole('alert').getByText(/Программа не найдена/).waitFor();
      await card.getByRole('button', { name: 'Включить', exact: true }).waitFor();

      // The address names no key: the person says which header carries it. The window never gets it back.
      card = await open('Задачи');
      await state(card, 'Нужен ключ');
      await card.getByLabel('Ключ', { exact: true }).fill('not-the-key-1234');
      await card.getByRole('button', { name: 'Сохранить ключ' }).click();
      await card.getByText('Сервер не принял ключ. Введите другой.').waitFor();
      const file = () => readFile(join(home, 'mcp/tasks.toml'), 'utf8');
      assert.match(await file(), /Bearer \$\{secret:Authorization\}/);
      await card.getByLabel('Ключ Authorization').fill('demo-value-7391');
      await card.getByRole('button', { name: 'Сохранить ключ' }).click();
      await state(card, 'Включён');
      assert.doesNotMatch(await file() + await page.locator('main').innerText(), /demo-value|not-the-key/);
      card = await open('Метрики');
      await state(card, 'Нужен вход');
      await app.evaluate(({ shell }) => { shell.openExternal = async url => { await fetch(url); }; });
      await card.getByRole('button', { name: 'Войти', exact: true }).click();
      await state(card, 'Включён');
      await menu(page, card, 'Выйти');
      await state(card, 'Нужен вход');

      // A changed command is asked about by itself, with the new command in the window.
      card = await open('Документы');
      await put('docs.toml', programFile('Документы', '--collection', 'catalog'));
      await state(card, 'Изменился');
      assert.equal(await all.count(), 0);
      await card.getByRole('button', { name: 'Включить снова' }).click();
      await state(card, 'Включён');
      assert.ok((await app.evaluate(() => globalThis.questions)).at(-1).includes('--collection catalog'));
      await menu(page, card, 'Удалить');
      await page.getByRole('dialog').getByRole('button', { name: 'Удалить', exact: true }).click();
      await card.waitFor({ state: 'detached' });
      await assert.rejects(readFile(join(home, 'mcp/docs.toml')), { code: 'ENOENT' });
    } finally {
      await app?.close();
      await keyed.close();
      await signed.close();
      await rm(home, { recursive: true, force: true, maxRetries: 3 });
    }
  });

test('a step of a process works only with the servers it names, and its run waits for the decision on a change',
  { timeout: 240_000 }, async () => {
    const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-mcprun-'));
    const notes = join(home, 'notes.jsonl');
    let app;
    try {
      await mkdir(join(home, 'mcp'));
      await writeFile(join(home, 'mcp/docs.toml'), programFile('Задачи', '--notes', notes));
      app = await launchCompany(home, await companyPackage());
      const page = await app.firstWindow();
      page.setDefaultTimeout(30_000);
      await answerDialogs(app, 1);
      await openTab(page, 'Расширения', 'MCP-серверы');
      const server = page.getByRole('article', { name: 'Сервер Задачи' });
      await server.getByRole('button', { name: 'Включить', exact: true }).click();
      await server.getByText('Включён', { exact: true }).waitFor();
      const alias = await page.evaluate(async () => {
        const { generation } = await window.flow.chat.state('main');
        return (await window.flow.mcp.list({ generation })).items[0].name;
      });
      await page.getByRole('link', { name: 'Процессы', exact: true }).click();
      await until(page, async () => (await window.flow.engine.status()).state === 'ready', undefined, 80_000);
      const publish = (id, servers) => publishNotes(page, id, servers);
      const start = async ({ target }) => {
        await until(page, async ({ id }) => (await window.flow.workflows.get(id)).applied?.status === 'active', target, 60_000);
        return page.evaluate(({ id, version }) => window.flow.runs.start({ workflowId: id, version }), target);
      };
      const ended = runId => until(page, async id => { const run = await window.flow.runs.get(id); return ['completed', 'failed', 'cancelled'].includes(run.status) && run; }, runId, 60_000);
      const plain = await ended((await start(await publish('plain-notes'))).runId);
      assert.equal(plain.status, 'completed');
      assert.equal(plain.steps.find(step => step.kind === 'agent').summary, 'Серверов у шага нет.');
      const named = await publish('named-notes', [alias]);
      assert.ok(JSON.stringify(named.content).includes(alias));
      const { runId } = await start(named);
      await page.getByRole('link', { name: /^Входящие/ }).first().click();
      const card = page.getByRole('article', { name: 'Разрешение инструмента' });
      await card.getByText('Проверить повторное нажатие').waitFor();
      await until(page, async id => (await window.flow.runs.get(id)).status === 'waiting', runId);
      await assert.rejects(readFile(notes), { code: 'ENOENT' });
      await card.getByRole('button', { name: 'Разрешить один раз' }).click();
      const run = await ended(runId);
      assert.equal(run.status, 'completed');
      assert.equal(run.steps.find(step => step.kind === 'agent').summary, 'Комментарий к PAY-241 оставлен.');
      assert.equal((await readFile(notes, 'utf8')).trim().split('\n').length, 1);

      // A card on a process stands in the chat that asked for it, and the chat goes on by itself after the decision.
      const before = (await page.evaluate(() => window.flow.runs.list())).length;
      await page.getByRole('link', { name: 'Чат', exact: true }).click();
      await page.getByRole('textbox', { name: 'Сообщение' }).fill('Запусти процесс plain-notes');
      await page.getByRole('button', { name: 'Отправить сообщение' }).click();
      const log = page.getByRole('log', { name: 'Сообщения чата' });
      await log.getByText('Запуск ждёт вашего решения.').waitFor();
      assert.equal((await page.evaluate(() => window.flow.runs.list())).length, before);
      await log.getByRole('article', { name: /^Запуск процесса/ }).getByRole('button', { name: 'Подтвердить действие' }).click();
      await log.getByText('Разрешено: запуск процесса «Разбор обращений».').waitFor();
      await log.getByText('Процесс запущен.').waitFor();
      await until(page, async count => (await window.flow.runs.list()).length === count, before + 1);

      // S8-11: another right on the server reaches the open page of the process that names it, and leaves the other one alone.
      await page.evaluate(id => { window.location.hash = '#/processes?workflow=' + id; }, 'named-notes');
      await page.getByRole('button', { name: 'Запустить', exact: true }).waitFor();
      await page.evaluate(async () => {
        const { chat, mcp } = window.flow, { generation } = await chat.state('main');
        const [{ path, revision, digest }] = (await mcp.list({ generation })).items, { epoch } = await mcp.permissions({ generation });
        await mcp.setPermission({ generation, epoch, path, revision, digest, change: { kind: 'tools', tools: ['add_comment'], policy: 'deny' } });
      });
      await page.getByText('Права процесса изменились. Подтвердите его ещё раз.').waitFor();
      assert.deepEqual(await page.evaluate(async () => Promise.all(['plain-notes', 'named-notes'].map(async id => (await window.flow.workflows.get(id)).deployment))), ['ready', 'blocked']);
      await page.getByRole('button', { name: 'Подтвердить ещё раз' }).click();
      await page.getByRole('article', { name: 'Разбор обращений' }).getByText(/изменились права на инструменты серверов MCP/).waitFor();
    } finally {
      await app?.close();
      await rm(home, { recursive: true, force: true, maxRetries: 3 });
    }
  });
