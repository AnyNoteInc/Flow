import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { becomes } from './support/becomes.mjs';
import { companyPackage } from './support/company-package.mjs';
import { launchCompany } from './support/launch.mjs';
import { answerDialogs, httpServer } from './support/mcp-server.mjs';
import { openTab } from './support/navigate.mjs';
import { choose, open as openList } from './support/select.mjs';
import { until } from './support/workflow.mjs';

// S8-10: the screen «Наблюдения» by pointer and keyboard, in the application as it is released. The site is a server of this
// test on this computer, a recorded Codex answers in place of the real one, and no program is opened.
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Тест', GIT_AUTHOR_EMAIL: 't@t.invalid',
  GIT_COMMITTER_NAME: 'Тест', GIT_COMMITTER_EMAIL: 't@t.invalid' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env });
const html = (title, body) => '<!doctype html><html><head><meta charset="utf-8"><title>' + title + '</title></head><body>' + body + '</body></html>';

async function shop() {
  const state = { build: 'Сборка идёт', errors: 3 };
  const server = createServer(({ url, headers }, response) => {
    const signed = /(?:^|; )session=person(?:;|$)/.test(headers.cookie ?? '');
    const show = (body, type = 'text/html; charset=utf-8', status = 200) => { response.writeHead(status, { 'content-type': type }); response.end(body); };
    const json = body => show(JSON.stringify(body), 'application/json');
    switch (new URL(url, 'http://127.0.0.1').pathname) {
      case '/build': return show(html('Сборка магазина', '<h1>' + state.build + '</h1><p>Ошибок: ' + state.errors + '</p>'));
      case '/private': return signed ? show(html('План выпуска', '<p>Выпуск назначен на пятницу</p>')) : (response.writeHead(302, { location: '/login' }), response.end());
      case '/login': return show(html('Вход', '<form><p>Войдите в магазин</p><input type="password" aria-label="Пароль"></form>'));
      case '/api/dashboards/uid/shop-errors': return json({ dashboard: { title: 'Магазин', panels: [
        { id: 2, title: 'Ошибки оплаты', type: 'timeseries', datasource: { uid: 'prom', type: 'prometheus' }, targets: [{ refId: 'A', expr: 'errors' }] },
        { id: 3, title: 'Время ответа', type: 'timeseries', datasource: { uid: 'prom', type: 'prometheus' }, targets: [{ refId: 'A', expr: 'latency' }] },
      ] } });
      case '/api/ds/query': return json({ results: { A: { frames: [['checkout', 0.4], ['payments', 2]].map(([name, value]) => (
        { schema: { fields: [{ name: 'Time', type: 'time' }, { name: 'Value', type: 'number', labels: { service: name } }] }, data: { values: [[1], [value]] } })) } } });
      default: return show('{}', 'application/json', 404);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { state, origin: 'http://127.0.0.1:' + server.address().port, close() { server.closeAllConnections(); server.close(); } };
}
const profile = async name => mkdtemp(join(await realpath(tmpdir()), 'flow-' + name + '-'));
const themes = ['light', 'dark'];
async function start(home, build) {
  const desktop = await launchCompany(home, build), page = await desktop.firstWindow(), errors = [];
  page.setDefaultTimeout(15_000);
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({ width: 1280, height: 800 });
  const { generation } = await until(page, async () => { const { generation, route } = await window.flow.chat.state('main'); return route && { generation }; });
  /** With FLOW_E2E_SHOTS set: the state as the person sees it, in both themes and widths. The page must not be wider than its window. */
  const shot = async name => {
    for (const width of [860, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      assert.ok(await page.locator('main').evaluate(el => el.scrollWidth <= el.clientWidth + 1), name + ' ' + width);
      if (process.env.FLOW_E2E_SHOTS) for (const theme of themes) {
        await page.evaluate(theme => window.flow.settings.set('general', { theme }), theme);
        await page.locator('html[data-theme=' + theme + ']').waitFor();
        await page.waitForTimeout(250);
        await page.screenshot({ path: join(process.env.FLOW_E2E_SHOTS, name + '-' + theme + '-' + width + '.png') });
      }
    }
  };
  return { desktop, page, generation, errors, shot };
}
const button = (page, name) => page.getByRole('button', { name, exact: true });
const list = page => page.getByRole('combobox', { name: 'Когда сообщить' });
/** The clipboard of the person is left alone: the page gets the paste itself. */
const paste = (page, text) => page.getByRole('textbox', { name: 'Ссылка' }).evaluate((field, text) => {
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', text);
  field.focus();
  field.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
}, text);
async function search(page, name, text) {
  await page.getByRole('combobox', { name, exact: true }).click();
  await page.getByRole('option').filter({ hasText: text }).first().click();
}

test('a person watches a page, a private page, a chart, a file, a branch and a program from one field', { timeout: 420_000, skip: process.platform !== 'darwin' && 'The pilot platform is macOS' }, async () => {
  const home = await profile('watchscreen'), base = await profile('watchfiles');
  const site = await shop(), build = await companyPackage();
  let desktop, page, generation, errors, shot;
  const cards = () => page.evaluate(generation => window.flow.inbox.watches({ generation }), generation);
  const items = () => page.evaluate(generation => window.flow.watches.list({ generation }), generation);
  const pick = path => desktop.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }); }, path);
  const add = () => button(page, 'Новое наблюдение').click();
  const details = name => page.getByRole('article', { name, exact: true });
  const follow = async title => {
    await button(page, 'Следить').click();
    await details(title).waitFor();
    await becomes(page, async ([generation, title]) => (await window.flow.watches.list({ generation })).find(item => item.title === title)?.checkedAt, [generation, title]);
  };
  try {
    ({ desktop, page, generation, errors, shot } = await start(home, build));
    await page.getByRole('link', { name: 'Наблюдения', exact: true }).click();
    const field = page.getByRole('textbox', { name: 'Ссылка' });
    await field.waitFor();
    assert.equal(await field.evaluate(el => el === document.activeElement), true);
    await shot('01-empty');

    // Not a link, and an address nobody answers at: each says so, and nothing can be saved by mistake.
    await page.keyboard.type('привет');
    await page.keyboard.press('Enter');
    await page.getByText('Это не похоже на ссылку.').waitFor();
    assert.equal(await button(page, 'Следить').count(), 0);
    await field.fill('http://127.0.0.1:9/closed');
    await page.keyboard.press('Enter');
    await page.getByText('127.0.0.1:9 не отвечает. Проверьте адрес и сеть.').waitFor();
    await shot('02-unreachable');

    // Paste a link, choose a condition from what was read, save.
    await field.fill('');
    await paste(page, site.origin + '/build');
    await page.getByText('Сборка магазина', { exact: true }).waitFor();
    assert.equal(await list(page).textContent(), 'Любое изменение');
    await shot('03-found');
    await choose(list(page), { label: 'Число перейдёт предел' });
    await page.getByRole('textbox', { name: 'Текст перед числом' }).fill('Ошибок');
    await choose(page.getByRole('combobox', { name: 'Больше или меньше' }), 'below');
    await page.getByRole('textbox', { name: 'Предел' }).fill('1');
    await page.getByText('Сейчас 3.').waitFor();
    await shot('04-number');
    await choose(list(page), { label: 'Появится текст' });
    assert.equal(await button(page, 'Следить').isDisabled(), true);
    await page.getByRole('textbox', { name: 'Текст', exact: true }).fill('Готово');
    await page.getByText('Сейчас условие не выполнено.').waitFor();
    await follow('Сборка магазина');
    await shot('05-watching');
    site.state.build = 'Готово';
    await button(page, 'Проверить сейчас').click();
    await page.getByText('Сработало', { exact: false }).first().waitFor();
    await page.getByText('Условие выполнено').waitFor();
    await shot('06-triggered');
    assert.equal((await cards()).length, 1);
    await page.getByRole('link', { name: 'Открыть карточку' }).click();
    const card = page.getByRole('article', { name: 'Наблюдение · Сборка магазина' });
    await card.getByRole('link', { name: site.origin + '/build' }).waitFor();
    await shot('07-card');
    await card.getByRole('button', { name: 'Прочитано' }).click();
    await until(page, async generation => (await window.flow.inbox.watches({ generation })).every(item => item.status !== 'pending'), generation);
    await page.getByRole('link', { name: 'Наблюдения', exact: true }).click();

    // A private page: the field says what is missing and what to do.
    await add();
    await paste(page, site.origin + '/private');
    await page.getByText('Без входа здесь ничего не видно. Включите «С моим входом».').waitFor();
    await page.getByRole('switch', { name: 'С моим входом' }).click();
    await page.getByText(/^Нужен вход на 127\.0\.0\.1/).waitFor();
    await shot('08-signin');
    await desktop.evaluate(({ session }, url) => session.fromPartition('persist:browser').cookies.set({ url, name: 'session', value: 'person' }), site.origin);
    // The person leaves to sign in and finds the form as it was.
    await page.getByRole('link', { name: 'Память', exact: true }).click();
    await page.getByRole('link', { name: 'Наблюдения', exact: true }).click();
    assert.equal(await field.inputValue(), site.origin + '/private');
    await page.getByText('Выпуск назначен на пятницу').waitFor();
    await choose(list(page), { label: 'Своими словами' });
    await page.getByRole('textbox', { name: 'Условие своими словами' }).fill('выпуск перенесли');
    await page.getByText('Название и повтор').click();
    await page.getByRole('switch', { name: 'Следить дальше после первого раза' }).click();
    await shot('09-words');
    await follow('План выпуска');

    // A board without a chart asks which one.
    await add();
    await paste(page, site.origin + '/d/shop-errors/shop?orgId=1');
    await page.getByRole('combobox', { name: 'Какой график' }).waitFor();
    await shot('10-board');
    await search(page, 'Какой график', 'Ошибки оплаты');
    await page.getByText('Ошибки оплаты · Магазин').waitFor();
    await choose(page.getByRole('combobox', { name: 'Какая линия' }), { label: 'service=payments' });
    await page.getByRole('textbox', { name: 'Предел' }).fill('5,5');
    await page.getByText('Сейчас 2.').waitFor();
    await shot('11-chart');
    await follow('Ошибки оплаты · Магазин');

    // A file from the system dialog, all by keyboard after it.
    const file = join(base, 'report.txt');
    await writeFile(file, 'Отчёт за ноябрь\n');
    await pick(file);
    await add();
    await button(page, 'Файл').focus();
    await page.keyboard.press('Enter');
    await page.getByText('Отчёт за ноябрь').waitFor();
    await shot('12-file');
    await button(page, 'Следить').focus();
    await page.keyboard.press('Enter');
    await details('report.txt').waitFor();
    await becomes(page, async generation => (await window.flow.watches.list({ generation })).find(item => item.title === 'report.txt')?.checkedAt, generation);
    await appendFile(file, 'Отчёт за декабрь\n');
    await button(page, 'Проверить сейчас').click();
    await until(page, async generation => (await window.flow.inbox.watches({ generation })).some(item => item.status === 'pending' && item.hit.title === 'report.txt'), generation);

    // A branch of a repository the person added.
    const pay = join(base, 'code', 'pay-api');
    await mkdir(pay, { recursive: true });
    git(pay, 'init', '-q', '-b', 'main');
    git(pay, 'commit', '-q', '--allow-empty', '-m', 'Начало');
    await add();
    await button(page, 'Репозиторий').click();
    await page.getByText('В «Потоке» пока нет папок с репозиториями.').waitFor();
    await pick(join(base, 'code'));
    await page.evaluate(generation => window.flow.repos.addFolder({ generation }), generation);
    await button(page, 'Репозиторий').click();
    await button(page, 'Репозиторий').click();
    await search(page, 'Репозиторий', 'pay-api');
    await search(page, 'Ветка', 'main');
    await shot('13-branch');
    await button(page, 'Выбрать').click();
    await page.getByText('Начало').first().waitFor();
    assert.equal((await openList(list(page)).then(rows => rows.allTextContents())).includes('Своими словами'), false);
    await page.keyboard.press('Escape');
    await page.getByText('Название и повтор').click();
    const branch = await page.getByRole('textbox', { name: 'Название' }).inputValue();
    await follow(branch);

    // Tools: none is connected here, and the choice says what to do.
    await add();
    await button(page, 'Инструмент MCP').click();
    await page.getByText(/^Нет инструментов для чтения/).waitFor();

    // A program by a person who never used Computer Use in the chat.
    const program = async (name, id) => {
      const path = join(base, name + '.app');
      await mkdir(join(path, 'Contents'), { recursive: true });
      await writeFile(join(path, 'Contents', 'Info.plist'), '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>' + id + '</string></dict></plist>');
      return path;
    };
    await pick(await program('Терминал', 'com.apple.Terminal'));
    await button(page, 'Программа').click();
    await page.getByText(/^В эту программу «Поток» не смотрит никогда/).waitFor();
    await pick(await program('Почта', 'com.apple.mail'));
    await button(page, 'Программа').click();
    await page.getByText('Разрешить смотреть в «Почта»?').waitFor();
    assert.deepEqual((await page.evaluate(() => window.flow.computerUse.apps())).map(({ app, policy }) => [app, policy]), [['com.apple.mail', 'ask']]);
    await shot('14-program');
    await button(page, 'Разрешить смотреть').click();
    await page.getByText(/Встреча перенесена на 15:00/).waitFor();
    await follow('Почта');

    // Change and stop.
    await button(page, 'Изменить').click();
    await choose(page.getByRole('combobox', { name: 'Как часто проверять' }), '60');
    await choose(page.getByRole('combobox', { name: 'До какого времени' }), '30');
    await shot('15-change');
    await button(page, 'Сохранить').click();
    await page.getByText('Изменения сохранены.').waitFor();
    const changed = (await items()).find(item => item.title === 'Почта');
    assert.equal(changed.everyMinutes, 60);
    assert.ok(Date.parse(changed.expiresAt) > Date.now() + 29 * 86_400_000);
    await shot('16-list');
    await button(page, 'Снять').click();
    await becomes(page, async generation => (await window.flow.watches.list({ generation })).find(item => item.title === 'Почта').status === 'cancelled', generation);

    // What went wrong stands in the list and in the details.
    await rm(file);
    site.close();
    await page.getByRole('option', { name: /План выпуска/ }).click();
    await button(page, 'Проверить сейчас').click();
    await page.getByText('Ответа нет. «Поток» попробует снова.').waitFor();
    await page.getByRole('option', { name: /Нет связи/ }).waitFor();
    await shot('17-trouble');
    await button(page, /^Показать завершённые/).click();
    await page.getByRole('option', { name: /report\.txt/ }).click();
    await shot('18-finished');
    assert.deepEqual(errors, []);
  } finally {
    await desktop?.close();
    site.close();
    await Promise.all([home, base].map(folder => rm(folder, { recursive: true, force: true, maxRetries: 3 })));
  }
});

test('a tool of a connected server is read by the clock only while its right is «Разрешить»', { timeout: 200_000 }, async () => {
  const home = await profile('watchtool'), build = await companyPackage();
  const record = { id: 'PAY-241', title: 'Повторное списание', status: 'На проверке' }, server = await httpServer({ record });
  const calls = () => server.requests.filter(item => item.method === 'tools/call').map(item => item.params);
  let desktop;
  try {
    const app = await start(home, build), { page, generation, shot } = app;
    desktop = app.desktop;
    await mkdir(join(home, 'mcp'), { recursive: true });
    await writeFile(join(home, 'mcp/tasks.toml'), '[mcp_servers."Задачи"]\nurl = "' + server.url + '"\n');
    await answerDialogs(desktop, 1);
    const card = page.getByRole('article', { name: 'Сервер Задачи' });
    const permit = async (tool, decision, label = tool) => {
      await openTab(page, 'Расширения', 'MCP-серверы');
      await choose(card.getByRole('combobox', { name: label }), decision);
      await until(page, async ({ generation, tool, decision }) => (await window.flow.mcp.permissions({ generation })).entries
        .filter(row => row.tool === tool).every(row => row.selected === decision), { generation, tool, decision });
      await page.getByRole('link', { name: 'Наблюдения', exact: true }).click();
    };
    const saved = () => page.evaluate(async generation => (await window.flow.watches.list({ generation }))[0], generation);
    await openTab(page, 'Расширения', 'MCP-серверы');
    await card.getByRole('button', { name: 'Включить', exact: true }).click();
    await card.getByText('Включён', { exact: true }).waitFor();
    // One the server says nothing about is not offered even with the right, and neither is one that changes something.
    await permit('getIssue', 'allow', 'Прочитать обращение');
    await page.getByRole('link', { name: 'Наблюдения', exact: true }).click();
    const offered = () => page.evaluate(async generation => (await window.flow.watches.tools({ generation })).map(item => item.tool), generation);
    assert.deepEqual(await offered(), ['search']);
    await button(page, 'Инструмент MCP').click();
    await search(page, 'Инструмент', 'Задачи · search');
    await page.getByRole('textbox', { name: 'query' }).fill('PAY-241');
    assert.deepEqual(calls(), []);
    await button(page, 'Прочитать').click();
    await page.getByText(/На проверке/).waitFor();
    await shot('23-tool');
    await page.getByText('Название и повтор').click();
    await page.getByRole('switch', { name: 'Следить дальше после первого раза' }).click();
    await button(page, 'Следить').click();
    await becomes(page, async generation => (await window.flow.watches.list({ generation }))[0]?.checkedAt, generation);
    assert.equal((await saved()).title, 'Задачи · search');
    assert.ok(calls().every(({ name, arguments: args }) => name === 'search' && args.query === 'PAY-241'));
    record.status = 'Готово';
    await button(page, 'Проверить сейчас').click();
    await until(page, async generation => (await window.flow.inbox.watches({ generation })).some(item => item.status === 'pending'), generation);

    // «Спросить» has nobody to ask at night: the server is not called, and the observation says why.
    await permit('search', 'ask');
    const before = calls().length;
    record.status = 'Закрыто';
    await button(page, 'Проверить сейчас').click();
    await page.getByText('Инструмент больше не стоит на «Разрешить». Верните право в «Расширения → MCP-серверы».').waitFor();
    await shot('24-tool-asks');
    assert.equal(calls().length, before);
    assert.equal((await saved()).error, 'access');
    assert.deepEqual(await offered(), []);
    const refused = await page.evaluate(([generation, subject]) => window.flow.watches.probe({ generation, subject }), [generation, (await saved()).subject]);
    assert.equal(refused.ok, false);
    assert.equal(calls().length, before);
    // Given back, it goes on from where it was.
    await permit('search', 'allow');
    await button(page, 'Проверить сейчас').click();
    await until(page, async ([generation, id]) => (await window.flow.watches.readings({ generation, id })).some(item => item.start.includes('Закрыто')), [generation, (await saved()).id]);
    assert.equal((await saved()).error, null);
    assert.equal(calls().length, before + 1);
    assert.deepEqual(app.errors, []);
  } finally {
    await desktop?.close();
    await server.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('the card of the chat sets an observation up where the person asked for it', { timeout: 200_000 }, async () => {
  const home = await profile('watchcard'), site = await shop(), build = await companyPackage();
  let desktop;
  try {
    const app = await start(home, build), { page, shot } = app;
    desktop = app.desktop;
    await page.getByRole('link', { name: 'Чат', exact: true }).click();
    await page.getByRole('textbox', { name: 'Сообщение' }).fill('Следи за ' + site.origin + '/build');
    await page.keyboard.press('Enter');
    const log = page.getByRole('log', { name: 'Сообщения чата' }), card = log.getByRole('article', { name: 'Новое наблюдение · Сборка магазина' });
    await card.getByRole('link', { name: site.origin + '/build' }).waitFor();
    await card.getByText('Когда сообщить: появится текст «Готово».').waitFor();
    // The list of sessions covers the chat of a narrow window until it is hidden.
    await page.getByRole('button', { name: 'Скрыть список сессий' }).click();
    await shot('19-chat-card');
    await card.getByRole('button', { name: 'Следить' }).click();
    await log.getByText('Слежу раз в 15 мин.: появится текст «Готово».').waitFor();
    await card.waitFor({ state: 'detached' });
    // An address behind the person's sign-in: the card says what every check does.
    await page.getByRole('textbox', { name: 'Сообщение' }).fill('Следи за ' + site.origin + '/private с моим входом');
    await page.keyboard.press('Enter');
    await card.getByText('При каждой проверке «Поток» откроет этот адрес с вашим входом.').waitFor();
    await shot('20-chat-card-signed');
    await card.getByRole('button', { name: 'Отклонить' }).click();
    await page.getByRole('link', { name: 'Наблюдения', exact: true }).click();
    await page.getByText('Предложил агент в чате, разрешили вы.').waitFor();
    await page.getByRole('link', { name: 'Настройки', exact: true }).click();
    await page.getByRole('button', { name: 'Наблюдения', exact: true }).click();
    await page.getByRole('combobox', { name: 'Проверок через Codex в день' }).waitFor();
    await shot('22-settings');
    assert.deepEqual(app.errors, []);
  } finally {
    await desktop?.close();
    site.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('a profile with observations of every former kind opens and says what became of them', { timeout: 200_000 }, async () => {
  const home = await profile('watchold'), site = await shop(), build = await companyPackage();
  let desktop;
  try {
    let app = await start(home, build);
    desktop = app.desktop;
    // One of today's kind gives the owner under which the former ones are written.
    const saved = await app.page.evaluate(([generation, url]) => window.flow.watches.observe({ generation, input: { version: 2, subject: { kind: 'page', url, login: false }, title: 'Сборка',
      rule: { kind: 'changed' }, everyMinutes: 60, repeat: true, action: { kind: 'notify' } } }), [app.generation, site.origin + '/build']);
    assert.equal(saved.ok, true);
    await desktop.close();
    const db = new Database(join(home, 'flow.db'));
    const { owner, mode } = db.prepare('SELECT owner,mode FROM watches').get(), at = Date.now(), end = at + 86_400_000;
    const add = db.prepare('INSERT INTO watches(id,owner,mode,source,target,expires_at,definition) VALUES(?,?,?,?,?,?,?)');
    const former = { jira: [{ event: 'issue.status', value: 'Done' }, { event: 'issue.assignee', value: 'ivan' }, { event: 'issue.field', field: 'priority', value: 'High' }, { event: 'issue.comment' }, { event: 'jql.added' }],
      gitlab: [{ event: 'mr.review', value: 'approved' }, { event: 'mr.comment' }, { event: 'pipeline.status', value: 'success' }], sentry: [{ event: 'issue.regression' }, { event: 'issue.frequency' }],
      mattermost: [{ event: 'mattermost.reply' }, { event: 'mattermost.mention' }], mail: [{ event: 'mail.reply' }], telegram: [{ event: 'telegram.reply' }] };
    const rows = Object.entries(former).flatMap(([source, conditions]) => conditions.map(condition => ({ source, condition })));
    rows.forEach(({ source, condition }, index) => {
      const id = randomUUID(), message = ['mattermost', 'mail', 'telegram'].includes(source), target = message ? randomUUID() : 'OLD-' + index;
      add.run(id, owner, mode, source, target, end, JSON.stringify({ source, target, project: message ? 'messages' : 'billing', condition, repeat: true, action: { kind: 'notify' }, onExpiry: 'notify',
        id, revision: 1, creator: 'user', createdAt: new Date(at).toISOString(), expiresAt: new Date(end).toISOString(), status: 'waiting' }));
    });
    db.close();
    app = await start(home, build);
    desktop = app.desktop;
    const { page, shot } = app;
    await page.getByRole('link', { name: /^Входящие/ }).click();
    const card = page.getByRole('article', { name: 'Наблюдение · Старые наблюдения закрыты' });
    await card.getByText(/OLD-0/).waitFor();
    await shot('20-old-card');
    await card.getByRole('link', { name: 'Открыть наблюдения' }).click();
    await page.getByText(/Это наблюдение работало через подключение, которого больше нет/).waitFor();
    assert.equal(await page.getByRole('option').count(), rows.length + 1);
    await shot('21-old');
    await button(page, 'Новое наблюдение').first().click();
    await page.getByRole('textbox', { name: 'Ссылка' }).waitFor();
    assert.deepEqual(app.errors, []);
  } finally {
    await desktop?.close();
    site.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
