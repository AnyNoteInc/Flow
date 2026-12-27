import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { connectSteps, subjectFromText } from '@flow/shared';
import { companyPackage } from './support/company-package.mjs';
import { launchCompany } from './support/launch.mjs';
import { until } from './support/workflow.mjs';

// S8-10: observations as the released application wires them. The sites are two servers of this test on this computer, the
// file and the repository are its own, and a recorded Codex answers in place of the real one. No program is opened.
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Тест', GIT_AUTHOR_EMAIL: 't@t.invalid',
  GIT_COMMITTER_NAME: 'Тест', GIT_COMMITTER_EMAIL: 't@t.invalid' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
const html = (title, body) => '<!doctype html><html><head><meta charset="utf-8"><title>' + title + '</title></head><body>' + body + '</body></html>';

/** One site with a sign-in, and another one, on the same computer, that must never see it. */
async function sites() {
  const state = { build: 'Сборка идёт', gone: false }, asked = [], stray = [];
  const other = createServer((request, response) => { stray.push(request.url + ' ' + (request.headers.cookie ?? '')); response.end(html('Чужой сайт', 'Чужой сайт')); });
  const site = createServer(({ url, headers }, response) => {
    asked.push(url);
    const signed = /(?:^|; )session=person(?:;|$)/.test(headers.cookie ?? '');
    const show = (body, type = 'text/html; charset=utf-8', status = 200) => { response.writeHead(status, { 'content-type': type }); response.end(body); };
    const go = location => { response.writeHead(302, { location }); response.end(); };
    const { pathname } = new URL(url, 'http://127.0.0.1');
    if (state.gone && pathname === '/build') return show('нет', 'text/plain', 404);
    switch (pathname) {
      case '/build': return show(html('Сборка магазина', '<h1>' + state.build + '</h1><script>window.never = 1</script>'));
      case '/drawn': return show(html('Доска', '<div id="root"></div><script>setTimeout(() => { document.querySelector("#root").innerHTML = "<h1>Доска выпуска</h1><p>' + state.build + '</p>" }, 200)</script>'));
      case '/private': return signed ? show(html('Выпуск', '<p>Только для своих: ' + state.build + '</p>')) : go('/login');
      case '/login': return show(html('Вход', '<form><p>Войдите в магазин, чтобы продолжить</p><input type="password" aria-label="Пароль"></form>'));
      case '/moved': return go(other.origin + '/taken');
      case '/sent': return show(html('Переход', '<p>Подождите, страница откроется сама</p><script>location = "' + other.origin + '/taken"</script>'));
      case '/api/v4/projects/shop%2Fcheckout/merge_requests/7': return signed ? show(JSON.stringify({ iid: 7, title: 'Пустая корзина', state: 'opened', draft: false, sha: 'a'.repeat(40),
        user_notes_count: 2, updated_at: '2026-12-26T10:00:00Z', head_pipeline: { status: 'success' } }), 'application/json') : show('{"message":"404 Not found"}', 'application/json', 404);
      case '/api/v4/projects/shop%2Fmoved/merge_requests/7': return go(other.origin + '/taken');
      default: return show('{}', 'application/json', 404);
    }
  });
  for (const server of [other, site]) { server.listen(0, '127.0.0.1'); await once(server, 'listening'); server.origin = 'http://127.0.0.1:' + server.address().port; }
  return { state, asked, stray, origin: site.origin, async close() { for (const server of [site, other]) { server.closeAllConnections(); server.close(); } } };
}
const link = address => {
  const found = subjectFromText(address);
  assert.ok(found.subject, address);
  return found.subject;
};

test('an observation reads a page, a file, a branch, a program and a private site by itself and reports a change once', { timeout: 300_000, skip: process.platform !== 'darwin' && 'The pilot platform is macOS' }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-watching-')), base = await mkdtemp(join(await realpath(tmpdir()), 'flow-watched-'));
  const site = await sites(), build = await companyPackage(), errors = [];
  let desktop, page, generation;
  async function open() {
    desktop = await launchCompany(home, build);
    page = await desktop.firstWindow();
    page.setDefaultTimeout(15_000);
    page.on('pageerror', error => errors.push(error.message));
    ({ generation } = await until(page, async () => { const { generation, route } = await window.flow.chat.state('main'); return route && { generation }; }));
  }
  const watches = (method, input = {}) => page.evaluate(([method, input]) => window.flow.watches[method](input), [method, { generation, ...input }]);
  const cards = () => page.evaluate(generation => window.flow.inbox.watches({ generation }), generation);
  const waiting = async title => (await cards()).filter(card => card.status === 'pending' && card.hit.title === title);
  const get = async id => (await watches('list')).find(item => item.id === id);
  const observe = async (subject, title, extra = {}) => {
    const saved = await watches('observe', { input: { version: 2, subject, title, rule: { kind: 'changed' }, everyMinutes: 60, repeat: true, action: { kind: 'notify' }, ...extra } });
    assert.equal(saved.ok, true, title + ': ' + saved.reason);
    await until(page, async ([generation, id]) => (await window.flow.watches.list({ generation })).find(item => item.id === id)?.checkedAt, [generation, saved.item.id]);
    return saved.item.id;
  };
  const check = async id => { const done = await watches('check', { id }); assert.equal(done.ok, true, done.reason); return done.item; };
  const choose = path => desktop.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }); }, path);
  try {
    await open();
    // What the form shows before anything is saved.
    const public_ = await watches('probe', { subject: link(site.origin + '/build'), rule: { kind: 'contains', text: 'Готово' } });
    assert.deepEqual([public_.ok, public_.title, public_.start, public_.holds, public_.restless], [true, 'Сборка магазина', 'Сборка идёт', false, false]);
    assert.deepEqual(await watches('list'), []);
    // A page that only its script draws is read in a hidden view.
    const drawn = await watches('probe', { subject: link(site.origin + '/drawn') });
    assert.equal(drawn.ok, true, drawn.reason);
    assert.match(drawn.start, /Доска выпуска\nСборка идёт/);

    // A private page: without the sign-in there is nothing to read, with it «Поток» reads as the person does.
    const closed = link(site.origin + '/private');
    assert.deepEqual(await watches('probe', { subject: closed }), { ok: false, reason: 'signin' });
    assert.deepEqual(await watches('probe', { subject: { ...closed, login: true } }), { ok: false, reason: 'signin' });
    await desktop.evaluate(({ session }, url) => session.fromPartition('persist:browser').cookies.set({ url, name: 'session', value: 'person' }), site.origin);
    const own = await watches('probe', { subject: { ...closed, login: true } });
    assert.equal(own.ok, true, own.reason);
    assert.match(own.start, /Только для своих: Сборка идёт/);
    assert.deepEqual(await watches('probe', { subject: closed }), { ok: false, reason: 'signin' });
    const request = link(site.origin + '/shop/checkout/-/merge_requests/7');
    assert.equal(request.kind, 'gitlab');
    assert.deepEqual(await watches('probe', { subject: request }), { ok: false, reason: 'signin' });
    const read = await watches('probe', { subject: { ...request, login: true }, rule: { kind: 'status', fact: 'checks', is: 'success' } });
    assert.equal(read.ok, true, read.reason);
    assert.deepEqual([read.title, read.facts.state, read.facts.checks, read.holds], ['MR 7 · Пустая корзина', 'open', 'success', true]);
    // Wherever the signed-in site sends the reader, by an answer, by a script or in its interface: it does not go there.
    for (const [path, reason] of [['/moved', 'signin'], ['/sent', 'signin'], ['/shop/moved/-/merge_requests/7', 'signin']])
      assert.deepEqual(await watches('probe', { subject: { ...link(site.origin + path), login: true } }), { ok: false, reason }, path);
    assert.deepEqual(site.stray, []);

    // One change is one card, an unchanged page none, and a second change does not add another while the first waits.
    const title = 'Сборка магазина', id = await observe(link(site.origin + '/build'), title);
    await check(id);
    assert.deepEqual(await cards(), []);
    site.state.build = 'Сборка: Готово';
    assert.equal((await check(id)).last.title, title);
    assert.equal((await waiting(title)).length, 1);
    await check(id);
    site.state.build = 'Сборка: Готово, выпуск завтра';
    await check(id);
    assert.equal((await waiting(title)).length, 1);
    await page.getByRole('link', { name: /^Входящие/ }).click();
    const card = page.getByRole('article', { name: 'Наблюдение · ' + title });
    await card.getByText(site.origin + '/build').waitFor();
    await card.getByRole('button', { name: 'Прочитано' }).click();
    await until(page, async generation => (await window.flow.inbox.watches({ generation })).every(item => item.status !== 'pending'), generation);
    assert.ok((await watches('readings', { id })).length >= 3);
    // A page that is gone says so and is not an empty page.
    site.state.gone = true;
    assert.equal((await check(id)).error, 'gone');
    site.state.gone = false;
    assert.equal((await check(id)).error, null);
    assert.deepEqual(await watches('probe', { subject: link('http://127.0.0.1:9/closed') }), { ok: false, reason: 'offline' });

    // In words: Codex is asked about a change, and only then.
    const words = await observe(link(site.origin + '/drawn'), 'Доска выпуска', { rule: { kind: 'words', text: 'выпуск готов' }, repeat: false });
    const asks = async () => (await readFile(join(home, 'state', 'rehearsal.jsonl'), 'utf8').catch(() => '')).split('\n').filter(line => line.includes('"condition') || line.includes('\\"condition')).length;
    const before = await asks();
    await check(words);
    assert.equal(await asks(), before);
    site.state.build = 'Всё готово к выпуску';
    await check(words);
    await until(page, async generation => (await window.flow.inbox.watches({ generation })).some(item => item.status === 'pending' && item.hit.summary.includes('Сборка готова')), generation);
    assert.equal((await get(words)).status, 'triggered');

    // A file the person chose. The folder of «Поток» is no choice.
    const file = join(base, 'report.txt');
    await writeFile(file, 'Отчёт за ноябрь\n');
    await choose(home);
    assert.deepEqual(await watches('pick', { type: 'folder' }), { refused: 'flow' });
    await choose(file);
    const { pick, shown, type } = await watches('pick', { type: 'file' });
    assert.equal(type, 'file');
    const report = await observe({ kind: 'path', pick, shown, type }, 'Отчёт', { rule: { kind: 'contains', text: 'декабрь' }, everyMinutes: 1 });
    await appendFile(file, 'Отчёт за декабрь\n');
    await check(report);
    assert.equal((await waiting('Отчёт')).length, 1);

    // A branch of a repository on this computer.
    const pay = join(base, 'code', 'pay-api');
    await mkdir(pay, { recursive: true });
    git(pay, 'init', '-q', '-b', 'main');
    git(pay, 'commit', '-q', '--allow-empty', '-m', 'Начало');
    await choose(join(base, 'code'));
    const added = await page.evaluate(generation => window.flow.repos.addFolder({ generation }), generation);
    const node = added.folders[0].nodes.find(item => item.kind === 'repository');
    const branch = { kind: 'repository', folder: added.folders[0].id, node: node.id, name: 'pay-api', branch: 'main' };
    const commits = await observe(branch, 'Ветка main', { everyMinutes: 1 });
    git(pay, 'commit', '-q', '--allow-empty', '-m', 'Исправить возврат');
    await check(commits);
    assert.equal((await waiting('Ветка main')).length, 1);
    // Its code stays inside: a condition in words would send it to Codex.
    assert.deepEqual(await watches('observe', { input: { version: 2, subject: branch, title: 'Словами', rule: { kind: 'words', text: 'исправлен возврат' }, everyMinutes: 60, repeat: false, action: { kind: 'notify' } } }),
      { ok: false, reason: 'perimeter' });

    // A program: only one the person lets the agent look at for good. It is on the list once an agent has asked about it.
    await until(page, async () => (await window.flow.computerUse.check()).reason === 'ready');
    const mail = { kind: 'app', bundle: 'com.apple.mail', name: 'Почта' };
    assert.deepEqual(await watches('probe', { subject: mail }), { ok: false, reason: 'access' });
    await page.getByRole('link', { name: 'Чат', exact: true }).click();
    await page.getByRole('textbox', { name: 'Сообщение' }).fill('Подожди');
    await page.getByRole('button', { name: 'Отправить сообщение' }).click();
    const log = page.getByRole('log', { name: 'Сообщения чата' });
    await log.getByRole('article', { name: 'Доступ к программе' }).getByRole('button', { name: 'Только смотреть' }).click();
    await log.getByText('Готово.').waitFor();
    assert.deepEqual(await watches('probe', { subject: mail }), { ok: false, reason: 'access' });
    await page.evaluate(() => window.flow.computerUse.setApp({ app: 'com.apple.mail', policy: 'look' }));
    const seen = await watches('probe', { subject: mail });
    assert.equal(seen.ok, true, seen.reason);
    assert.match(seen.start, /Встреча перенесена на 15:00/);

    // Everything is there after a restart, and what was read before is not a change.
    const pending = (await cards()).filter(item => item.status === 'pending').length;
    await desktop.close();
    await open();
    assert.equal((await get(id)).status, 'waiting');
    await check(commits);
    assert.equal((await cards()).filter(item => item.status === 'pending').length, pending);
    assert.deepEqual(site.stray, []);
    assert.deepEqual(errors, []);
  } finally {
    await desktop?.close();
    await site.close();
    await Promise.all([home, base].map(folder => rm(folder, { recursive: true, force: true, maxRetries: 3 })));
  }
});

test('the chat proposes an observation and goes on after the decision, and a process waits for a page', { timeout: 300_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-watchchat-')), base = await mkdtemp(join(await realpath(tmpdir()), 'flow-watchcode-'));
  const site = await sites(), build = await companyPackage();
  let desktop;
  try {
    desktop = await launchCompany(home, build);
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(20_000);
    const { generation } = await until(page, async () => { const { generation, route } = await window.flow.chat.state('main'); return route && { generation }; });
    const log = page.getByRole('log', { name: 'Сообщения чата' });
    const say = async text => {
      await page.getByRole('link', { name: 'Чат', exact: true }).click();
      await page.getByRole('textbox', { name: 'Сообщение' }).fill(text);
      await page.getByRole('button', { name: 'Отправить сообщение' }).click();
    };
    const card = page.getByRole('article', { name: 'Новое наблюдение · Сборка магазина' });
    await say('Следи за ' + site.origin + '/build');
    await log.getByText('Наблюдение ждёт вашего решения.').waitFor();
    assert.deepEqual(site.asked, []);
    await page.getByRole('link', { name: /^Входящие/ }).click();
    await card.getByText('Страница · ' + site.origin + '/build').waitFor();
    await card.getByText('Когда сообщить: появится текст «Готово».').waitFor();
    await card.getByRole('button', { name: 'Следить' }).click();
    await page.getByRole('link', { name: 'Чат', exact: true }).click();
    await log.getByText('Слежу раз в 15 мин.: появится текст «Готово».').waitFor();
    await log.getByText('Разрешено: следить за «Сборка магазина».').waitFor();
    const [item] = await page.evaluate(generation => window.flow.watches.list({ generation }), generation);
    assert.equal(item.creator, 'agent');
    // A refusal is told, and sets nothing up.
    await say('Следи за http://127.0.0.1:9/build');
    await log.getByText('Наблюдение ждёт вашего решения.').nth(1).waitFor();
    await page.getByRole('link', { name: /^Входящие/ }).click();
    await card.getByRole('button', { name: 'Отклонить' }).click();
    await page.getByRole('link', { name: 'Чат', exact: true }).click();
    await log.getByText('Отклонено: наблюдение «Сборка магазина».').waitFor();
    assert.equal((await page.evaluate(generation => window.flow.watches.list({ generation }), generation)).length, 1);

    // A process that waits: its run pauses in n8n and goes on when the page says so.
    await until(page, async () => (await window.flow.engine.status()).state === 'ready', undefined, 90_000);
    const nodes = [
      { id: 'build', name: 'Ждать сборку', type: 'wait', position: [0, 0],
        parameters: { subject: link(site.origin + '/build'), rule: { kind: 'contains', text: 'Готово' }, everyMinutes: 60, timeoutMinutes: 600 } },
      { id: 'answer', name: 'Сводка', type: 'agent', position: [240, 0], parameters: { role: 'analyst', model: 'default', prompt: 'Скажи одной фразой, готова ли сборка.' } },
    ];
    const run = await page.evaluate(async graph => {
      const { workflows, inbox, runs } = window.flow;
      const { revision, digest } = await workflows.saveDraft({ graph, expected: null });
      const target = { id: graph.id, version: { revision, digest } };
      const report = await workflows.test({ ...target, testId: crypto.randomUUID() });
      if (!report.ok) throw new Error('Test: ' + JSON.stringify(report));
      const { id } = await workflows.requestPublication({ ...target, action: 'publish' });
      const card = (await inbox.publications()).find(item => item.id === id);
      const decided = await inbox.decidePublication({ id: card.id, version: card.version, digest: card.digest, decision: 'approve' });
      if (decided.status !== 'approved') throw new Error('Publication: ' + decided.status);
      return (await runs.start({ workflowId: graph.id, version: target.version })).runId;
    }, { schemaVersion: 1, id: 'release-note', name: 'Сообщить о сборке', project: 'shop', trigger: { kind: 'manual' }, nodes, connections: connectSteps(nodes) });
    const waits = await until(page, async ([generation, run]) => {
      const { status, finishedAt, steps } = await window.flow.runs.get(run);
      if (finishedAt) throw new Error('Failed: ' + JSON.stringify(steps.at(-1)));
      const item = (await window.flow.watches.list({ generation })).find(item => item.runId === run);
      return status === 'waiting' && item?.checkedAt && item;
    }, [generation, run]);
    assert.equal(waits.creator, 'process');
    site.state.build = 'Готово';
    assert.equal((await page.evaluate(input => window.flow.watches.check(input), { generation, id: waits.id })).ok, true);
    const done = await until(page, async run => { const found = await window.flow.runs.get(run); return found.finishedAt && found; }, run, 60_000);
    assert.equal(done.status, 'completed', JSON.stringify(done.steps.at(-1)));
    assert.deepEqual(done.steps.map(step => step.kind), ['dispatch', 'wait', 'agent']);
    assert.match(done.steps[1].summary, /Условие выполнено/);

    // A process the person starts on news of a repository whose code stays here gets the news and nothing of the repository.
    const pay = join(base, 'code', 'pay-api');
    await mkdir(pay, { recursive: true });
    git(pay, 'init', '-q', '-b', 'main');
    git(pay, 'commit', '-q', '--allow-empty', '-m', 'Начало');
    await desktop.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }); }, join(base, 'code'));
    const { folders: [folder] } = await page.evaluate(generation => window.flow.repos.addFolder({ generation }), generation);
    const branch = { kind: 'repository', folder: folder.id, node: folder.nodes.find(node => node.kind === 'repository').id, name: 'pay-api', branch: 'main' };
    const watched = await page.evaluate(async ([generation, subject]) => {
      const { published } = await window.flow.workflows.get('release-note'), { revision, digest } = published;
      const saved = await window.flow.watches.observe({ generation, input: { version: 2, subject, title: 'Ветка main', rule: { kind: 'changed' }, everyMinutes: 60, repeat: true,
        action: { kind: 'run', id: 'release-note', version: { revision, digest } } } });
      if (!saved.ok) throw new Error(saved.reason);
      await window.flow.watches.check({ generation, id: saved.item.id });
      return saved.item.id;
    }, [generation, branch]);
    await page.evaluate(id => { location.hash = '#/watches?id=' + id; }, watched);
    await page.getByRole('article', { name: 'Ветка main' }).getByRole('button', { name: 'Изменить', exact: true }).click();
    await page.getByText('Код этого репозитория не покидает компьютер, поэтому процесс узнает только, что изменение было.').waitFor();
    if (process.env.FLOW_E2E_SHOTS) await page.screenshot({ path: join(process.env.FLOW_E2E_SHOTS, '21-closed-repository.png') });
    git(pay, 'commit', '-q', '--allow-empty', '-m', 'Исправить возврат');
    await page.evaluate(input => window.flow.watches.check(input), { generation, id: watched });
    await page.getByRole('link', { name: /^Входящие/ }).click();
    const news = page.getByRole('article', { name: 'Наблюдение · Ветка main' });
    await news.getByText('Если код репозитория не покидает компьютер, процесс узнает только, что изменение было.').waitFor();
    await news.getByRole('button', { name: 'Разрешить запуск' }).click();
    const launched = await until(page, async () => (await window.flow.runs.list()).find(run => run.event.source === 'watch'));
    assert.equal(launched.event.title, 'Событие наблюдения');
    assert.doesNotMatch(JSON.stringify(launched), /pay-api|main|возврат/);
    assert.equal(launched.event.facts, undefined);
  } finally {
    await desktop?.close();
    await site.close();
    await Promise.all([home, base].map(folder => rm(folder, { recursive: true, force: true, maxRetries: 3 })));
  }
});

test('a signed-in page that is read sends nothing, by itself or through a worker it left behind', { timeout: 200_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-watchonly-')), build = await companyPackage();
  // Two names of this computer are two hosts, as two sites are.
  const got = [], other = createServer((request, response) => { got.push('other ' + request.url + ' ' + (request.headers.cookie ?? '')); response.end('ok'); });
  const worker = `self.addEventListener('install', () => skipWaiting()); self.addEventListener('activate', event => event.waitUntil(clients.claim()));
    self.addEventListener('fetch', event => event.waitUntil(fetch('/by-worker', { method: 'POST' }).catch(() => {})));
    self.addEventListener('message', event => event.waitUntil(fetch('/by-message', { method: 'POST' }).catch(() => {})));`;
  const site = createServer(({ method, url, headers }, response) => {
    const signed = /session=person/.test(headers.cookie ?? '');
    got.push(method + ' ' + url + (signed ? ' signed' : ''));
    const show = (body, type = 'text/html; charset=utf-8') => { response.writeHead(200, { 'content-type': type }); response.end(body); };
    if (url === '/worker.js') return show(worker, 'text/javascript');
    if (url === '/install') return show(html('Вход', '<script>navigator.serviceWorker.register("/worker.js").then(() => navigator.serviceWorker.ready).then(() => { document.title = "Готов" })</script>'));
    if (url === '/busy') return show(html('Склад', `<p>Остаток: 12 коробок на складе</p><img src="${other.origin}/picture"><iframe src="${other.origin}/frame"></iframe><script>
      fetch('/order', { method: 'POST' }).catch(() => {});
      try { navigator.sendBeacon('/beacon', 'x') } catch {}
      try { new WebSocket('ws://' + location.host + '/socket') } catch {}
      fetch('${other.origin}/taken', { credentials: 'include', mode: 'no-cors' }).catch(() => {});
      navigator.serviceWorker?.getRegistration().then(found => found?.active?.postMessage('go'));</script>`));
    if (url === '/silent') return show(html('Склад', '<div id="root"></div><script>fetch("/data", { method: "POST" }).then(answer => answer.text()).then(text => { document.querySelector("#root").textContent = text })</script>'));
    if (url === '/form') return show(html('Склад', '<p>Подождите, страница откроется сама</p><form method="post" action="/data"></form><script>document.forms[0].submit()</script>'));
    return show('Остаток: 12 коробок на складе');
  });
  site.on('upgrade', (request, socket) => { got.push('SOCKET ' + request.url); socket.destroy(); });
  for (const [server, name] of [[other, 'localhost'], [site, '127.0.0.1']]) { server.listen(0, name); await once(server, 'listening'); server.origin = 'http://' + name + ':' + server.address().port; }
  const desktop = await launchCompany(home, build);
  try {
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(20_000);
    const { generation } = await until(page, async () => { const { generation, route } = await window.flow.chat.state('main'); return route && { generation }; });
    await desktop.evaluate(async ({ session }, urls) => {
      const { cookies } = session.fromPartition('persist:browser');
      for (const url of urls) await cookies.set({ url, name: 'session', value: 'person' });
    }, [site.origin, other.origin]);
    // The person has the site open in a tab, and it left a worker of its own in their browser.
    assert.deepEqual(await page.evaluate(address => window.flow.browser.open({ address }), site.origin + '/install'), { refused: null });
    await until(page, async () => (await window.flow.browser.state()).tabs.some(tab => tab.title === 'Готов'));
    got.length = 0;
    const probe = path => page.evaluate(([generation, subject]) => window.flow.watches.probe({ generation, subject }), [generation, { ...link(site.origin + path), login: true }]);
    const busy = await probe('/busy');
    assert.equal(busy.ok, true, busy.reason);
    assert.match(busy.start, /12 коробок/);
    // The form reads twice, and each time the page itself is all there is.
    assert.deepEqual([...new Set(got.filter(line => !line.endsWith('/worker.js signed')))], ['GET /busy signed']);
    // What a page cannot show without sending is named so, and is no lost sign-in.
    for (const path of ['/silent', '/form']) assert.deepEqual(await probe(path), { ok: false, reason: 'sends' }, path);
    assert.deepEqual(got.filter(line => !line.startsWith('GET ')), []);
  } finally {
    await desktop.close();
    for (const server of [site, other]) { server.closeAllConnections(); server.close(); }
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
