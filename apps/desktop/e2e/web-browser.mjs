import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { launch } from './support/launch.mjs';

const shots = process.env.FLOW_E2E_SHOTS;
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = server => new Promise(resolve => server.close(() => resolve()));

/** Training pages on this computer: a sign-in, a page that probes what it may do, links out and a file to save. */
function trainingSite(other, file) {
  const reports = [];
  const sessions = new Set();
  const page = (title, body) => '<!doctype html><meta charset="utf-8"><title>' + title + '</title><body>' + body;
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const send = (status, html, headers = {}) => { response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers }); response.end(html); };
    if (url.pathname === '/report' && request.method === 'POST') {
      let body = '';
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => { reports.push(JSON.parse(body)); send(204, ''); });
      return;
    }
    if (url.pathname === '/') return send(200, page('Учебная страница', `<h1>Учебная страница</h1><script>
      (async () => {
        const settle = (promise, ms = 3000) => Promise.race([promise, new Promise(resolve => setTimeout(() => resolve('timeout'), ms))]);
        const out = { flow: typeof window.flow, require: typeof require, process: typeof process, ipc: typeof window.ipcRenderer };
        out.notification = Notification.permission;
        out.notify = await settle(Notification.requestPermission());
        out.geolocation = await settle(navigator.permissions.query({ name: 'geolocation' }).then(state => state.state, () => 'error'));
        out.position = await settle(new Promise(resolve => navigator.geolocation.getCurrentPosition(() => resolve('granted'), error => resolve('code ' + error.code))));
        out.media = await settle(navigator.mediaDevices.getUserMedia({ audio: true }).then(() => 'granted', error => error.name));
        out.clipboard = await settle(navigator.clipboard.readText().then(() => 'read', error => error.name));
        out.other = await settle(fetch('http://127.0.0.1:${other}/ping').then(() => 'reached', () => 'blocked'));
        await fetch('/report', { method: 'POST', body: JSON.stringify(out) });
        document.title = 'Проверка завершена';
      })();
    </script>`));
    if (url.pathname === '/links') return send(200, page('Ссылки', `
      <a id="mail" href="mailto:anna@example.test">почта</a>
      <a id="app" href="flowtest://open">программа</a>
      <a id="file" href="file:///etc/hosts">файл</a>
      <a id="plain" href="http://example.test/">http</a>
      <a id="save" href="/${file}">скачать</a>
      <a id="popup" href="/account" target="_blank">в новой вкладке</a>`));
    if (url.pathname === '/' + file) return send(200, 'secret-file', { 'content-disposition': 'attachment; filename="' + file + '"', 'content-type': 'text/plain' });
    if (url.pathname === '/login' && request.method === 'POST') {
      const token = randomBytes(16).toString('hex');
      sessions.add(token);
      return send(303, '', { location: '/account', 'set-cookie': 'sid=' + token + '; Max-Age=86400; Path=/; HttpOnly; SameSite=Lax' });
    }
    if (url.pathname === '/login') return send(200, page('Вход', '<form method="post"><input name="user" value="Анна"><input type="password" name="password"><button>Войти</button></form>'));
    if (url.pathname === '/account') {
      const sid = /(?:^|; )sid=([a-f0-9]+)/.exec(request.headers.cookie ?? '')?.[1];
      return send(200, sessions.has(sid) ? page('Вы вошли как Анна', 'Кабинет') : page('Вы не вошли', '<a href="/login">Войти</a>'));
    }
    send(404, page('Нет страницы', ''));
  });
  return { server, reports };
}

const inPage = (app, origin, script) => app.evaluate(async ({ webContents }, { origin, script }) => {
  const contents = webContents.getAllWebContents().find(item => item.getURL().startsWith(origin));
  if (!contents) throw new Error('No page');
  return contents.executeJavaScript(script, true);
}, { origin, script });
// The page is drawn by the window itself, so the window gets the size, not an emulated viewport.
const resize = app => app.evaluate(({ BrowserWindow }) => {
  const window = BrowserWindow.getAllWindows().find(item => item.webContents.getURL().startsWith('flow://'));
  window.setContentSize(1440, 900);
});
const children = app => app.evaluate(({ BrowserWindow }) => {
  const window = BrowserWindow.getAllWindows().find(item => item.webContents.getURL().startsWith('flow://'));
  return window.contentView.children.map(view => view.getBounds());
});

// S7-07: the built-in browser. Every page is a training page on 127.0.0.1; a test profile reaches nothing else.
test('the built-in browser keeps pages away from Flow, refuses permissions, files and other programs, and keeps a sign-in', { timeout: 150_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-web-'));
  const file = 'flow-e2e-' + randomBytes(6).toString('hex') + '.txt';
  let hits = 0;
  const other = createServer((_request, response) => { hits++; response.end('pong'); });
  const otherPort = await listen(other);
  const site = trainingSite(otherPort, file);
  const port = await listen(site.server);
  const origin = 'http://127.0.0.1:' + port;
  let app;
  try {
    // A machine without a camera answers "not found" before it asks for the permission. Chromium's test devices make
    // the refusal itself visible everywhere.
    app = await launch(home, { switches: ['--use-fake-device-for-media-stream'] });
    let page = await app.firstWindow();
    page.setDefaultTimeout(10_000);
    await resize(app);
    const openPanel = async () => {
      await page.getByRole('link', { name: 'Обзор', exact: true }).click();
      await page.getByRole('button', { name: 'Рабочая панель' }).click();
      const panel = page.getByRole('complementary', { name: 'Рабочая панель' });
      await panel.getByRole('tab', { name: 'Браузер' }).click();
      return panel;
    };
    let panel = await openPanel();
    const address = () => panel.getByRole('textbox', { name: 'Адрес' });
    const type = async text => { await address().fill(text); await address().press('Enter'); };
    const tabs = () => panel.getByRole('list', { name: 'Вкладки браузера' }).getByRole('listitem');

    // Addresses the person may not open, and nothing is created before the browser is used.
    const profile = join(home, 'state/electron/Partitions/browser');
    assert.equal(await readdir(profile).then(() => true, () => false), false);
    await type('javascript:alert(1)');
    await panel.getByRole('alert').filter({ hasText: 'Открываются сайты по https:' }).waitFor();
    await type('http://anna:secret@127.0.0.1:' + port + '/');
    await panel.getByRole('alert').filter({ hasText: 'Уберите имя и пароль' }).waitFor();
    for (const address of ['file:///etc/hosts', 'flow://ui/index.html', 'http://example.test/'])
      assert.deepEqual(await page.evaluate(address => window.flow.browser.open({ address }), address), { refused: 'scheme' });
    assert.deepEqual((await page.evaluate(() => window.flow.browser.state())).tabs, []);
    assert.deepEqual(await page.evaluate(() => window.flow.browser.logins()), []);
    assert.equal(await readdir(profile).then(() => true, () => false), false);

    // The page probes what it may do.
    await type(origin + '/');
    await tabs().filter({ hasText: 'Проверка завершена' }).waitFor();
    assert.equal(site.reports.length, 1);
    assert.deepEqual(site.reports[0], {
      flow: 'undefined', require: 'undefined', process: 'undefined', ipc: 'undefined',
      notification: 'denied', notify: 'denied', geolocation: 'denied', position: 'code 1',
      media: 'NotAllowedError', clipboard: 'NotAllowedError', other: 'blocked',
    });
    assert.equal(hits, 0);
    const config = await app.evaluate(({ webContents, session }, origin) => {
      const contents = webContents.getAllWebContents().find(item => item.getURL().startsWith(origin));
      const prefs = contents.getLastWebPreferences();
      return { sandbox: prefs.sandbox, contextIsolation: prefs.contextIsolation, node: prefs.nodeIntegration, preload: !!prefs.preload,
        webview: prefs.webviewTag, separate: contents.session !== session.defaultSession, folder: contents.session.storagePath,
        agent: contents.getUserAgent() };
    }, origin);
    assert.equal(config.folder, join(home, 'state/electron/Partitions/browser'));
    assert.doesNotMatch(config.agent, /Electron|flow\//);
    delete config.folder; delete config.agent;
    assert.deepEqual(config, { sandbox: true, contextIsolation: true, node: false, preload: false, webview: false, separate: true });

    // The page sits where the panel leaves room for it, and hides under a modal window.
    const host = await panel.getByRole('region', { name: /^Страница/ }).boundingBox();
    const [bounds] = await children(app);
    assert.deepEqual(bounds, { x: Math.round(host.x), y: Math.round(host.y), width: Math.round(host.width), height: Math.round(host.height) });
    if (shots) await page.screenshot({ path: join(shots, 'browser-panel.png') });
    await page.getByRole('button', { name: 'Быстрый переход' }).click();
    await page.getByRole('dialog', { name: 'Быстрый переход' }).waitFor();
    await page.waitForFunction(() => document.querySelector('.browser-page p'));
    assert.deepEqual(await children(app), []);
    await page.keyboard.press('Escape');
    await page.getByRole('dialog', { name: 'Быстрый переход' }).waitFor({ state: 'hidden' });
    await delay(300);
    assert.equal((await children(app)).length, 1);
    await panel.getByRole('tab', { name: 'Изменения' }).click();
    await delay(300);
    assert.deepEqual(await children(app), []);
    await panel.getByRole('tab', { name: 'Браузер' }).click();
    await tabs().first().waitFor();

    // Links to other programs, files and plain http stay where they are; a file is not saved.
    await type(origin + '/links');
    await tabs().filter({ hasText: 'Ссылки' }).waitFor();
    const notice = text => panel.getByRole('status').filter({ hasText: text }).waitFor();
    // Chromium itself does not let a site open file: addresses, so that link changes nothing at all.
    for (const [id, text] of [['mail', 'другую программу'], ['app', 'другую программу'], ['file', null], ['plain', 'Адрес не открыт'], ['save', 'Загрузки во встроенном браузере выключены']]) {
      await inPage(app, origin, `document.getElementById('${id}').click()`);
      if (text) await notice(text); else await delay(500);
      assert.equal((await page.evaluate(() => window.flow.browser.state())).tabs[0].url, origin + '/links');
      if (!text) continue;
      await page.evaluate(() => window.flow.browser.state()).then(state => page.evaluate(id => window.flow.browser.go({ id, action: 'reload' }), state.tabs[0].id));
      await panel.getByRole('status').waitFor({ state: 'detached' });
    }
    const downloads = await app.evaluate(({ app }) => app.getPath('downloads'));
    assert.equal((await readdir(downloads).catch(() => [])).includes(file), false);
    // A window the page opens becomes a tab.
    await inPage(app, origin, `document.getElementById('popup').click()`);
    await tabs().filter({ hasText: 'Вы не вошли' }).waitFor();
    assert.equal(await tabs().count(), 2);
    // A site on the network: a test profile reaches nothing but this computer.
    await type('example.test');
    await notice('Страница не открылась');

    // A sign-in survives a restart of the application.
    await type(origin + '/login');
    await tabs().filter({ hasText: 'Вход' }).waitFor();
    await inPage(app, origin, `document.forms[0].password.value = 'pass'; document.forms[0].submit()`);
    await tabs().filter({ hasText: 'Вы вошли как Анна' }).waitFor();
    await app.close();
    app = undefined;
    app = await launch(home);
    page = await app.firstWindow();
    page.setDefaultTimeout(10_000);
    await resize(app);
    panel = await openPanel();
    assert.deepEqual((await page.evaluate(() => window.flow.browser.state())).tabs, []);
    await type(origin + '/account');
    await tabs().filter({ hasText: 'Вы вошли как Анна' }).waitFor();

    // The settings list the sign-in and forget it.
    await page.getByRole('link', { name: 'Настройки', exact: true }).click();
    await page.getByRole('button', { name: 'Computer use', exact: true }).click();
    const logins = page.getByRole('region', { name: 'Сохранённые входы' });
    await logins.getByText('127.0.0.1').waitFor();
    if (shots) await page.screenshot({ path: join(shots, 'browser-logins.png') });
    await logins.getByRole('button', { name: 'Удалить вход на 127.0.0.1' }).click();
    await logins.getByText('Сохранённых входов нет.').waitFor();
    panel = await openPanel();
    const [current] = (await page.evaluate(() => window.flow.browser.state())).tabs;
    await page.evaluate(id => window.flow.browser.go({ id, action: 'reload' }), current.id);
    await tabs().filter({ hasText: 'Вы не вошли' }).waitFor();
  } finally {
    await app?.close().catch(() => {});
    await Promise.all([close(site.server), close(other)]);
    await rm(home, { recursive: true, force: true });
  }
});

// S7-07 review: an address on this computer is reached only by its own pages, or by the person in the tab where they typed it.
test('pages of one origin cannot reach another origin on this computer, even one the person typed', { timeout: 150_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-guard-'));
  const hits = [];
  const target = createServer((request, response) => {
    hits.push(request.method + ' ' + request.url);
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><meta charset="utf-8"><title>Страница Б</title>Б');
  });
  target.on('upgrade', (request, socket) => { hits.push('UPGRADE ' + request.url); socket.destroy(); });
  const targetPort = await listen(target);
  const b = 'http://127.0.0.1:' + targetPort;
  const source = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/redirect') { response.writeHead(302, { location: b + '/redirected' }); response.end(); return; }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (url.pathname === '/account') { response.end('<!doctype html><meta charset="utf-8"><title>Кабинет А</title>А'); return; }
    response.end(`<!doctype html><meta charset="utf-8"><title>Страница А</title><iframe name="sink"></iframe><script>
      async function attack() {
        await fetch('${b}/fetch', { mode: 'no-cors' }).catch(() => {});
        await new Promise(resolve => { const image = new Image(); image.onload = image.onerror = resolve; image.src = '${b}/image'; });
        const frame = document.createElement('iframe'); frame.src = '${b}/frame'; document.body.append(frame);
        const form = document.createElement('form'); form.method = 'post'; form.action = '${b}/form'; form.target = 'sink';
        document.body.append(form); form.submit();
        await new Promise(resolve => { const socket = new WebSocket('ws://127.0.0.1:${targetPort}/socket');
          socket.onopen = socket.onerror = socket.onclose = resolve; setTimeout(resolve, 1500); });
        await new Promise(resolve => setTimeout(resolve, 800));
        document.title = 'Попытка';
      }
    </script>`);
  });
  const sourcePort = await listen(source);
  const a = 'http://127.0.0.1:' + sourcePort;
  let app;
  try {
    app = await launch(home);
    const page = await app.firstWindow();
    page.setDefaultTimeout(10_000);
    await resize(app);
    await page.getByRole('link', { name: 'Обзор', exact: true }).click();
    await page.getByRole('button', { name: 'Рабочая панель' }).click();
    const panel = page.getByRole('complementary', { name: 'Рабочая панель' });
    await panel.getByRole('tab', { name: 'Браузер' }).click();
    const address = () => panel.getByRole('textbox', { name: 'Адрес' });
    const type = async text => { await address().fill(text); await address().press('Enter'); };
    const tabs = () => panel.getByRole('list', { name: 'Вкладки браузера' }).getByRole('listitem');
    const state = () => page.evaluate(() => window.flow.browser.state());
    const run = (origin, script) => inPage(app, origin, script);
    // The notice of a tab, read from the core rather than the panel, which shows only the active tab.
    const noticed = async (match, kind) => {
      for (let i = 0; i < 50; i++) {
        if ((await state()).tabs.some(tab => tab.url.startsWith(match) && tab.notice === kind)) return;
        await delay(100);
      }
      assert.fail('no ' + kind + ' notice on ' + match);
    };
    // A reload clears the notice, so the next one is new.
    const clean = async () => {
      const active = (await state()).active;
      await page.evaluate(id => window.flow.browser.go({ id, action: 'reload' }), active);
      await panel.getByRole('status').waitFor({ state: 'detached' });
    };

    // Only A was typed. Its page tries every way to B, and so does a redirect of the person's own navigation.
    await type(a + '/');
    await tabs().filter({ hasText: 'Страница А' }).waitFor();
    const tryAll = async () => {
      await run(a, 'attack()');
      await run(a, `window.open('${b}/opened')`);
      await run(a, `location.href = '${b}/navigated'`);
      await delay(800);
    };
    await tryAll();
    assert.deepEqual(hits, []);
    assert.equal((await state()).tabs.find(tab => tab.url.startsWith(a)).url, a + '/');
    await clean();
    await type(a + '/redirect');
    await panel.getByRole('status').filter({ hasText: 'Адрес не открыт' }).waitFor();
    assert.deepEqual(hits, []);

    // B typed in a tab of its own reaches the page there, and still nothing from A, nor through a redirect elsewhere.
    assert.deepEqual(await page.evaluate(address => window.flow.browser.open({ address }), b + '/'), { refused: null });
    await tabs().filter({ hasText: 'Страница Б' }).waitFor();
    assert.deepEqual(hits, ['GET /']);
    const first = (await state()).tabs[0].id;
    await page.evaluate(id => window.flow.browser.select({ id }), first);
    await page.evaluate(({ id, address }) => window.flow.browser.navigate({ id, address }), { id: first, address: a + '/' });
    await tabs().filter({ hasText: 'Страница А' }).waitFor();
    await tryAll();
    await clean();
    await type(a + '/redirect');
    await panel.getByRole('status').filter({ hasText: 'Адрес не открыт' }).waitFor();
    assert.deepEqual(hits, ['GET /']);

    // A page keeps at most three tabs it opened; windows of its own origin open.
    await type(a + '/');
    await tabs().filter({ hasText: 'Страница А' }).waitFor();
    await run(a, `for (let i = 0; i < 5; i++) window.open('/account?' + i)`);
    await noticed(a + '/', 'popups');
    await delay(800);
    assert.equal((await state()).tabs.filter(tab => tab.url.startsWith(a + '/account')).length, 3);
    assert.equal((await state()).tabs.length, 5);

    // A zoomed window: the page still covers the place the panel left for it.
    const box = async () => panel.getByRole('region', { name: /^Страница/ }).boundingBox();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(item => item.webContents.getURL().startsWith('flow://')).webContents.setZoomFactor(1.25));
    await delay(600);
    const zoomed = await box();
    const [bounds] = await children(app);
    for (const [key, value] of Object.entries({ x: zoomed.x, y: zoomed.y, width: zoomed.width, height: zoomed.height }))
      assert.ok(Math.abs(bounds[key] - Math.round(value * 1.25)) <= 2, key + ' ' + bounds[key] + ' ' + value);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(item => item.webContents.getURL().startsWith('flow://')).webContents.setZoomFactor(1));
    // A reload of the interface takes the page off the window; the panel of the new page places it again, and only there.
    const detached = app.evaluate(({ BrowserWindow }) => new Promise(resolve => {
      const window = BrowserWindow.getAllWindows().find(item => item.webContents.getURL().startsWith('flow://'));
      window.webContents.once('did-navigate', () => setImmediate(() => resolve(window.contentView.children.length)));
      window.webContents.reload();
    }));
    assert.equal(await detached, 0);
    await page.waitForLoadState('load');
    await page.getByRole('link', { name: 'Обзор', exact: true }).waitFor();
    await delay(800);
    assert.deepEqual(await children(app), []);
    await page.getByRole('button', { name: 'Рабочая панель' }).click();
    await panel.getByRole('tab', { name: 'Браузер' }).click();
    const again = await panel.getByRole('region', { name: /^Страница/ }).boundingBox();
    await delay(600);
    assert.deepEqual(await children(app), [{ x: Math.round(again.x), y: Math.round(again.y), width: Math.round(again.width), height: Math.round(again.height) }]);
    assert.equal((await state()).tabs.length, 5);
    await app.close();
    app = undefined;

    // The journal names what was refused, never where.
    const journal = [];
    for (const entry of await readdir(join(home, 'logs'), { recursive: true, withFileTypes: true }).catch(() => []))
      if (entry.isFile()) journal.push(await readFile(join(entry.parentPath, entry.name)).catch(() => Buffer.alloc(0)));
    const text = Buffer.concat(journal).toString('latin1');
    assert.match(text, /browser\.blocked/);
    for (const needle of ['127.0.0.1:' + targetPort, '127.0.0.1:' + sourcePort, '/redirect', '/navigated']) assert.equal(text.includes(needle), false, needle);
  } finally {
    await app?.close().catch(() => {});
    await Promise.all([close(source), close(target)]);
    await rm(home, { recursive: true, force: true });
  }
});
