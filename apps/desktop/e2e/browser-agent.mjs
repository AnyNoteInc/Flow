import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pageScript } from '../src/browser-page.ts';
import { launch } from './support/launch.mjs';
import { until } from './support/workflow.mjs';

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = server => new Promise(resolve => server.close(() => resolve()));
const password = 'Robot-Pa55-' + Math.random().toString(36).slice(2, 10);

/** Training pages on this computer: a form to send, a sign-in, an account page. */
function trainingSite() {
  const posts = [];
  const page = (title, body) => '<!doctype html><meta charset="utf-8"><title>' + title + '</title><body>' + body;
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const send = (status, html, headers = {}) => { response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers }); response.end(html); };
    if (request.method === 'POST') {
      let body = '';
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => {
        posts.push({ path: url.pathname, fields: Object.fromEntries(new URLSearchParams(body)) });
        if (url.pathname === '/signin') send(303, '', { location: '/account', 'set-cookie': 'sid=1; Path=/; HttpOnly' });
        else send(200, page('Отправлено', '<h1>Отправлено</h1>'));
      });
      return;
    }
    if (url.pathname === '/form') return send(200, page('Учебная форма', `<h1>Заявка</h1>
      <form method="post" action="/send">
        <label>Имя <input name="name"></label>
        <label>Пароль <input type="password" name="password"></label>
        <button>Отправить</button>
      </form>
      <a href="https://example.test/">Пример</a>`));
    if (url.pathname === '/login') return send(200, page('Вход', `<form method="post" action="/signin">
      <label>Логин <input name="user"></label><label>Пароль <input type="password" name="password"></label><button>Войти</button></form>`));
    if (url.pathname === '/tricks') return send(200, page('Подвохи', `<form method="post" action="/send">
        <input type="hidden" name="method" value="get">
        <label>Пароль <input type="password" name="secret" id="pw"></label>
        <label>Код <input type="password" name="code" id="pw2"></label>
        <textarea name="note" aria-label="Заметка"></textarea>
        <label for="go" role="button">Подпись отправки</label><button id="go" hidden>Скрытая</button>
        <button>Отправить</button>
      </form>`));
    if (url.pathname === '/account') return send(200, page('Кабинет', '<h1>Кабинет</h1>'));
    send(404, page('Нет страницы', ''));
  });
  return { server, posts };
}

const inPage = (app, origin, script) => app.evaluate(async ({ webContents }, { origin, script }) => {
  const contents = webContents.getAllWebContents().find(item => item.getURL().startsWith(origin));
  if (!contents) throw new Error('No page');
  return contents.executeJavaScript(script, true);
}, { origin, script });

// S7-08: the agent's tools of the built-in browser, played from a recording on training pages of this computer.
test('the agent reads and fills pages of allowed sites only, sends a form once after approval and never touches a password', { timeout: 180_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-agentweb-'));
  const site = trainingSite();
  const port = await listen(site.server);
  const origin = 'http://127.0.0.1:' + port;
  let app;
  try {
    app = await launch(home);
    const page = await app.firstWindow();
    page.setDefaultTimeout(15_000);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(item => item.webContents.getURL().startsWith('flow://')).setContentSize(1440, 900));
    await until(page, async () => !!(await window.flow.chat.state('main')).route);
    const state = () => page.evaluate(() => window.flow.browser.state());
    const active = async () => { const now = await state(); return now.tabs.find(tab => tab.id === now.active); };
    const send = async text => {
      await page.evaluate(async text => window.flow.chat.send({
        threadId: 'main', generation: (await window.flow.chat.state('main')).generation, text, requestId: crypto.randomUUID(),
      }), text);
      const result = await until(page, async text => {
        const chat = await window.flow.chat.state('main');
        return !chat.busy && chat.messages.at(-1)?.role === 'assistant' && chat.messages.some(item => item.text === text) && chat;
      }, text);
      assert.equal(result.error, undefined, text);
      return result;
    };
    const panel = page.getByRole('complementary', { name: 'Рабочая панель' });
    const openPanel = async () => {
      await page.getByRole('link', { name: 'Обзор', exact: true }).click();
      if (!await panel.isVisible()) await page.getByRole('button', { name: 'Рабочая панель' }).click();
      await panel.getByRole('tab', { name: 'Браузер' }).click();
    };
    const inbox = async name => {
      await page.getByRole('link', { name: 'Входящие', exact: true }).click();
      const card = page.getByRole('article', { name });
      await card.waitFor();
      return card;
    };
    const go = address => page.evaluate(async ({ address }) => {
      const now = await window.flow.browser.state();
      await window.flow.browser.navigate({ id: now.active, address });
    }, { address });
    const loaded = title => until(page, async title => {
      const now = await window.flow.browser.state();
      const tab = now.tabs.find(item => item.id === now.active);
      return tab && !tab.loading && tab.title === title && tab;
    }, title);

    // The person opens a training page; the agent may not read it until the person allows the site.
    await openPanel();
    await panel.getByRole('textbox', { name: 'Адрес' }).fill(origin + '/form');
    await panel.getByRole('textbox', { name: 'Адрес' }).press('Enter');
    await loaded('Учебная форма');
    // The agent works in the browser only in a session where the person switched it on; such a session is not remembered.
    const allowed = panel.getByRole('switch', { name: 'Агент работает в браузере' });
    await allowed.click();
    await page.waitForFunction(() => document.querySelector('[aria-label="Агент работает в браузере"]')?.checked === true);
    await panel.getByText('Сообщения этой сессии не запоминаются', { exact: false }).waitFor();
    assert.equal((await page.evaluate(() => window.flow.chat.state('main'))).browser, true);
    await send('Заполни учебную форму во встроенном браузере');
    assert.equal(await inPage(app, origin, `document.querySelector('[name=name]').value`), '');
    let card = await inbox('Разрешение сайта');
    await card.getByText(origin, { exact: false }).first().waitFor();
    await card.getByRole('button', { name: 'Разрешить сайт' }).click();
    await card.waitFor({ state: 'detached' });
    assert.deepEqual(await page.evaluate(() => window.flow.browser.sites()), [{ site: origin, policy: 'allow' }]);

    // It fills the name, cannot type the password nor press the send button, and asks to send the form.
    await openPanel();
    await send('Сайт разрешён, заполни форму');
    assert.equal(await inPage(app, origin, `document.querySelector('[name=name]').value`), 'Анна');
    assert.equal(await inPage(app, origin, `document.querySelector('[name=password]').value`), '');
    assert.deepEqual(site.posts, []);
    assert.equal((await active()).agent, true);
    card = await inbox('Отправка формы');
    await card.getByText('Анна').waitFor();
    await card.getByText('скрыто').waitFor();
    await card.getByText(origin + '/send', { exact: false }).first().waitFor();
    await card.getByRole('button', { name: 'Снимок страницы' }).waitFor();
    await card.getByRole('button', { name: 'Отправить форму' }).click();
    await page.getByRole('status').filter({ hasText: 'Форма отправлена' }).waitFor();
    assert.deepEqual(site.posts, [{ path: '/send', fields: { name: 'Анна', password: '' } }]);

    // A form that changed after the card is not sent.
    await go(origin + '/form');
    await loaded('Учебная форма');
    await openPanel();
    await inPage(app, origin, `document.querySelector('[name=name]').value = 'Анна'`);
    await send('Отправь форму ещё раз');
    await inPage(app, origin, `document.querySelector('[name=name]').value = 'Борис'`);
    card = await inbox('Отправка формы');
    await card.getByRole('button', { name: 'Отправить форму' }).click();
    await page.getByRole('status').filter({ hasText: 'Страница изменилась' }).waitFor();
    await card.waitFor({ state: 'detached' });
    assert.equal(site.posts.length, 1);

    // A site the person did not allow: no tab opens, and a link there stays where it is.
    const before = (await state()).tabs.length;
    await openPanel();
    await send('Открой https://example.test/');
    assert.equal((await state()).tabs.length, before);
    card = await inbox('Разрешение сайта');
    await card.getByText('example.test', { exact: false }).first().waitFor();
    await card.getByRole('button', { name: 'Отклонить' }).click();
    await card.waitFor({ state: 'detached' });
    await openPanel();
    await send('Перейди по ссылке «Пример»');
    await until(page, async () => {
      const now = await window.flow.browser.state();
      return now.tabs.find(item => item.id === now.active)?.notice === 'site';
    });
    assert.match((await active()).url, /\/form$/);

    // The agent hands the tab to the person to sign in, and goes on when they say so.
    await go(origin + '/login');
    await loaded('Вход');
    await send('Войди на учебный сайт');
    assert.equal((await active()).waiting, 'signin');
    await openPanel();
    const done = panel.getByRole('button', { name: 'Готово, продолжить' });
    await done.waitFor();
    await inPage(app, origin, `document.querySelector('[name=user]').value = 'Анна'; document.querySelector('[name=password]').value = 'own'; document.forms[0].submit()`);
    await loaded('Кабинет');
    await done.click();
    await until(page, async () => {
      const chat = await window.flow.chat.state('main');
      return !chat.busy && chat.messages.at(-1)?.text === 'Вижу кабинет, продолжаю.';
    });
    assert.equal((await active()).waiting, undefined);

    // A service account: the core types its password from the keychain, the agent never sees it.
    await page.evaluate(({ site, password }) => window.flow.browser.setAccount({ site, account: { username: 'robot', password } }), { site: origin, password });
    const [saved] = await page.evaluate(() => window.flow.browser.accounts());
    assert.equal(saved.site, origin);
    assert.equal(saved.username, 'robot');
    assert.match(saved.secret, /^browser\.[0-9a-f]{24}$/);
    await go(origin + '/login');
    await loaded('Вход');
    await send('Войди служебной учётной записью');
    await loaded('Кабинет');
    assert.deepEqual(site.posts.at(-1), { path: '/signin', fields: { user: 'robot', password } });

    // A picture of the page the person sees.
    await openPanel();
    await send('Сделай снимок страницы');
    const chat = await page.evaluate(() => window.flow.chat.state('main'));
    assert.equal(JSON.stringify(chat).includes(password), false);

    // The core's page script against a hostile page, in the isolated world the tools use.
    await go(origin + '/tricks');
    await loaded('Подвохи');
    const core = operation => app.evaluate(({ webContents }, { origin, code }) => webContents.getAllWebContents()
      .find(item => item.getURL().startsWith(origin)).executeJavaScriptInIsolatedWorld(1001, [{ code }], true), { origin, code: pageScript(operation) });
    const refOf = (lines, label) => new RegExp(JSON.stringify(label) + ' \\[(e\\d+)\\]').exec(lines.join('\n'))?.[1];
    // The person types a code and shows it as text before the agent ever looks: the core watched from the start.
    await inPage(app, origin, `const code = document.querySelector('#pw2'); code.value = 'person-code-55'; code.dispatchEvent(new Event('input', { bubbles: true })); code.type = 'text'`);
    await inPage(app, origin, `document.querySelector('#pw').value = 'person-typed-7'`);
    let read = await core({ op: 'read', limit: 400 });
    assert.match(read.lines.join('\n'), /"Пароль" \[e\d+\] password/);
    assert.match(read.lines.join('\n'), /"Код" \[e\d+\] password/);
    assert.equal(read.lines.join('\n').includes('person-code-55'), false);
    // A password field the page turns into text ("show password") stays a password field.
    await inPage(app, origin, `document.querySelector('#pw').type = 'text'`);
    read = await core({ op: 'read', limit: 400 });
    assert.equal(read.lines.join('\n').includes('person-typed-7'), false);
    assert.match(read.lines.join('\n'), /"Пароль" \[e\d+\] password/);
    assert.equal((await core({ op: 'secrets' })).rects.length, 2);
    assert.deepEqual(await core({ op: 'type', ref: refOf(read.lines, 'Пароль'), text: 'x' }), { ok: false, error: 'secret' });
    // A field named "method" does not make the card say GET, and the password stays hidden on it.
    const sendRef = refOf(read.lines, 'Отправить');
    const described = await core({ op: 'form', ref: sendRef });
    assert.equal(described.form.method, 'post');
    assert.equal(described.form.action, origin + '/send');
    assert.deepEqual(described.form.fields.find(field => field.name === 'secret'), { name: 'secret', label: 'Пароль', secret: true, value: '' });
    // A label of a submit button is a submit button too.
    assert.deepEqual(await core({ op: 'click', ref: refOf(read.lines, 'Подпись отправки') }), { ok: false, error: 'submit' });
    // A value longer than the card shows is refused, not cut.
    assert.deepEqual(await core({ op: 'type', ref: refOf(read.lines, 'Заметка'), text: 'а'.repeat(2500) }), { ok: true });
    assert.deepEqual(await core({ op: 'form', ref: sendRef }), { ok: false, error: 'large' });
    // The sign-in of the core does not send a form the agent filled.
    assert.deepEqual(await core({ op: 'signin' }), { ok: false, error: 'signin' });
    assert.equal(site.posts.filter(post => post.path === '/send').length, 1);
    await app.close();
    app = undefined;

    // Nothing kept on disk holds the password: not the databases, not the journal.
    const files = [];
    for (const entry of await readdir(home, { recursive: true, withFileTypes: true }))
      if (entry.isFile()) files.push(join(entry.parentPath, entry.name));
    for (const file of files) {
      const text = await readFile(file).then(bytes => bytes.toString('latin1'), () => '');
      assert.equal(text.includes(password), false, file);
    }
    const journal = (await Promise.all(files.filter(file => file.includes('/logs/')).map(file => readFile(file, 'utf8').catch(() => '')))).join('\n');
    assert.match(journal, /browser\.agent\.submitted/);
    assert.match(journal, /browser\.agent\.stale/);
    assert.equal(journal.includes('127.0.0.1:' + port), false);
  } finally {
    await app?.close().catch(() => {});
    await close(site.server);
    await rm(home, { recursive: true, force: true });
    await delay(10);
  }
});
