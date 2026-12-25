import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testProfiles } from './support/stage-three.mjs';
import { choose } from './support/select.mjs';

async function files(folder) {
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  return (await Promise.all(entries.map(entry => entry.isDirectory() ? files(join(folder, entry.name)) : [join(folder, entry.name)]))).flat();
}

// S6-17.1: company connections are saved without reaching the company. The test build keeps
// their secrets in memory; neither flow.db, logs nor the renderer ever see the token again.
testProfiles('company connections keep their token out of the profile and the window', { timeout: 90_000 }, async launch => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-company-'));
  const token = 'glpat-e2eCompanyToken7Qw3';
  let desktop;
  try {
    desktop = await launch(home);
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(12_000);
    await page.getByRole('link', { name: 'Настройки', exact: true }).click();
    await page.getByRole('button', { name: 'Подключения', exact: true }).click();
    const panel = page.getByRole('region', { name: 'Подключения компании' });
    await panel.getByText('Подключений пока нет.').waitFor();
    await panel.getByRole('button', { name: 'Добавить подключение' }).click();
    await panel.getByLabel('Имя подключения').fill('gitlab-main');
    await panel.getByLabel('Адрес').fill('https://gitlab.company.test/');
    await panel.getByLabel('Проекты (группа/проект)').fill('payments/billing-api');
    await panel.getByRole('button', { name: 'Сохранить подключение' }).click();
    await panel.getByText(/Введите секрет/).waitFor();
    await panel.getByLabel('Токен').fill(token);
    await panel.getByRole('button', { name: 'Сохранить подключение' }).click();
    await panel.getByText('Подключение «gitlab-main» сохранено.').waitFor();
    const card = panel.getByRole('article', { name: 'gitlab-main' });
    await card.getByText('https://gitlab.company.test/').waitFor();

    // Projects change without the token; a new address asks for it again.
    await card.getByRole('button', { name: 'Изменить' }).click();
    assert.equal(await panel.getByLabel('Токен').inputValue(), '');
    assert.match(await panel.getByLabel('Токен').getAttribute('placeholder'), /Сохранён/);
    await panel.getByLabel('Проекты (группа/проект)').fill('payments/billing-api\npayments/ledger');
    await panel.getByRole('button', { name: 'Сохранить подключение' }).click();
    await panel.getByText('Подключение «gitlab-main» сохранено.').waitFor();
    await card.getByRole('button', { name: 'Изменить' }).click();
    await panel.getByLabel('Адрес').fill('https://gitlab.elsewhere.test/');
    await panel.getByRole('button', { name: 'Сохранить подключение' }).click();
    await panel.getByText(/Введите секрет/).waitFor();
    await panel.getByRole('button', { name: 'Отмена' }).click();

    const listed = await page.evaluate(() => window.flow.company.connections.list());
    assert.deepEqual(listed.map(item => [item.connection.name, item.revision, item.connection.projects, item.connection.token]),
      [['gitlab-main', 2, ['payments/billing-api', 'payments/ledger'], '${secret:company.gitlab-main.token}']]);
    assert.ok(!JSON.stringify(listed).includes(token));
    // The window cannot point a connection at a secret the core did not give it.
    await assert.rejects(page.evaluate(() => window.flow.company.connections.save({ expected: null, secrets: {},
      connection: { kind: 'sentry', name: 'sentry', origin: 'https://sentry.company.test/', organization: 'company', projects: ['api'],
        token: '${secret:company.gitlab-main.token}' } })));
    assert.ok(!(await page.content()).includes(token));

    await card.getByRole('button', { name: 'Удалить' }).click();
    await card.getByRole('button', { name: 'Удалить' }).click();
    await panel.getByText('Подключение удалено вместе с секретами.').waitFor();
    assert.deepEqual(await page.evaluate(() => window.flow.company.connections.list()), []);
    await desktop.close();
    desktop = undefined;
    for (const file of await files(home)) assert.ok(!(await readFile(file)).includes(token), file);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true });
  }
});

/** A GitLab answering on loopback over HTTPS, with a certificate authority made for this run. */
async function companyGitLab(folder) {
  const run = (...args) => execFileSync('openssl', args, { cwd: folder, stdio: 'ignore' });
  run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '1', '-subj', '/CN=Company Test CA');
  run('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=127.0.0.1');
  await writeFile(join(folder, 'san.ext'), 'subjectAltName=IP:127.0.0.1\n');
  run('x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.pem', '-days', '1', '-extfile', 'san.ext');
  const seen = [];
  const server = createServer({ key: await readFile(join(folder, 'server.key')), cert: await readFile(join(folder, 'server.pem')) }, (request, response) => {
    seen.push({ url: request.url, authorization: request.headers.authorization });
    response.writeHead(200, { 'content-type': 'application/json', date: new Date().toUTCString() });
    response.end(JSON.stringify(request.url === '/gitlab/api/v4/version' ? { version: '17.5.0' } :
      request.url === '/gitlab/api/health' ? { database: 'ok', version: '11.4.0' } :
      request.url === '/gitlab/api/datasources/uid/prom-main' ? { uid: 'prom-main', type: 'prometheus' } :
      request.url?.startsWith('/gitlab/api/v4/projects/') ? { id: 7, path_with_namespace: 'payments/billing-api', default_branch: 'main',
        archived: false, permissions: { project_access: { access_level: 30 } } } : []));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const ca = await readFile(join(folder, 'ca.pem'), 'utf8');
  return { server, seen, ca, origin: `https://127.0.0.1:${server.address().port}/gitlab/` };
}

// S6-17.2: «Проверить подключение» goes through the company connectors process to the
// connection's own address only. The test profile reaches loopback servers and nothing else.
testProfiles('company connections are checked through the connectors process, on loopback only', { timeout: 90_000 }, async launch => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-company-'));
  const certificates = await mkdtemp(join(await realpath(tmpdir()), 'flow-company-ca-'));
  const gitlab = await companyGitLab(certificates);
  const token = 'glpat-e2eCheckToken5Kd9';
  let desktop;
  try {
    desktop = await launch(home);
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(20_000);
    const save = connection => page.evaluate(input => window.flow.company.connections.save(input), connection);
    assert.deepEqual((await save({ expected: null, secrets: { token }, connection: { kind: 'gitlab', name: 'gitlab-main', origin: gitlab.origin,
      ca: gitlab.ca, projects: ['payments/billing-api'], token: '${secret:company.gitlab-main.token}' } })).ok, true);
    assert.deepEqual((await save({ expected: null, secrets: { token: 'sntrys_e2e' }, connection: { kind: 'sentry', name: 'sentry',
      origin: 'https://sentry.company.test/', organization: 'company', projects: ['billing-api'], token: '${secret:company.sentry.token}' } })).ok, true);
    await page.getByRole('link', { name: 'Настройки', exact: true }).click();
    await page.getByRole('button', { name: 'Подключения', exact: true }).click();
    const panel = page.getByRole('region', { name: 'Подключения компании' });
    const card = panel.getByRole('article', { name: 'gitlab-main' });
    await card.getByRole('button', { name: 'Проверить подключение' }).click();
    await card.getByText('Подключено', { exact: true }).waitFor();
    assert.ok(gitlab.seen.length >= 2);
    assert.ok(gitlab.seen.every(item => item.authorization === 'Bearer ' + token));
    // A company host outside loopback is never reached from the test profile.
    const sentry = panel.getByRole('article', { name: 'sentry' });
    await sentry.getByRole('button', { name: 'Проверить подключение' }).click();
    await sentry.getByText('Сервер недоступен', { exact: true }).waitFor();
    // S6-17.6: Grafana is asked through the process that answers agents.
    const before = gitlab.seen.length;
    assert.deepEqual((await save({ expected: null, secrets: { token: 'glsa_e2eGrafana3' }, connection: { kind: 'grafana', name: 'metrics', origin: gitlab.origin,
      ca: gitlab.ca, datasources: ['prom-main'], token: '${secret:company.metrics.token}',
      limits: { timeoutSeconds: 20, maxResults: 200, maxRangeHours: 24, maxBytes: 1048576 } } })).ok, true);
    assert.equal((await page.evaluate(() => window.flow.company.connections.check('metrics'))).result, 'ok');
    assert.ok(gitlab.seen.slice(before).length >= 3 && gitlab.seen.slice(before).every(item => item.authorization === 'Bearer glsa_e2eGrafana3'));
    // S6-17.5: Exchange is asked through its own process and Chromium, which trusts only the macOS store:
    // the authority made for this run is not in it, so no request and no password goes out.
    const requests = gitlab.seen.length;
    assert.deepEqual((await save({ expected: null, secrets: { password: 'e2eMailPassword8' }, connection: { kind: 'exchange', name: 'mail',
      ews: new URL('/EWS/Exchange.asmx', gitlab.origin).href, mailbox: 'anna@company.test',
      auth: { scheme: 'ntlm', user: 'COMPANY\\anna', password: '${secret:company.mail.password}' } } })).ok, true);
    await panel.getByRole('button', { name: 'Добавить подключение' }).click();
    await panel.getByRole('button', { name: 'Отмена' }).click();
    await page.getByRole('link', { name: 'Обзор', exact: true }).click();
    await page.getByRole('link', { name: 'Настройки', exact: true }).click();
    await page.getByRole('button', { name: 'Подключения', exact: true }).click();
    const mail = panel.getByRole('article', { name: 'mail', exact: true });
    await mail.getByRole('button', { name: 'Проверить подключение' }).click();
    await mail.getByText('Сертификат сервера не принят', { exact: true }).waitFor();
    assert.equal(gitlab.seen.length, requests);
    assert.ok(!(await page.content()).includes(token));
  } finally {
    await desktop?.close();
    gitlab.server.close();
    await rm(home, { recursive: true, force: true });
    await rm(certificates, { recursive: true, force: true });
  }
}, [0]);

// S6-17.5b: Telegram's sign-in goes from the settings through its own packaged process to the
// training TDLib. The session lives in the profile, its key only in the keychain of the core.
testProfiles('the settings sign in to Telegram, pick chats and leave without a trace', { timeout: 90_000 }, async launch => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-company-'));
  const phone = '+9996612345', password = 'учебный пароль', apiHash = '0123456789abcdef0123456789abcdef';
  let desktop;
  try {
    desktop = await launch(home);
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(20_000);
    await page.getByRole('link', { name: 'Настройки', exact: true }).click();
    await page.getByRole('button', { name: 'Подключения', exact: true }).click();
    const panel = page.getByRole('region', { name: 'Подключения компании' });
    await panel.getByRole('button', { name: 'Добавить подключение' }).click();
    await choose(panel.getByLabel('Система'), 'telegram');
    await panel.getByLabel('Имя подключения').fill('telegram');
    await panel.getByLabel('api_id').fill('123456');
    await panel.getByLabel('api_hash').fill(apiHash);
    await panel.getByRole('button', { name: 'Сохранить подключение' }).click();
    const card = panel.getByRole('article', { name: 'telegram' });
    await card.getByRole('button', { name: 'Вход и чаты' }).click();
    const next = card.getByRole('button', { name: 'Продолжить' });
    await card.getByLabel('Номер телефона').fill('+7 999 000-00-00');
    await next.click();
    await card.getByText('Telegram не знает такого номера.').waitFor();
    await card.getByLabel('Номер телефона').fill(phone);
    await next.click();
    await card.getByLabel('Код').fill('11111');
    await next.click();
    await card.getByText('Неверный код.').waitFor();
    await card.getByLabel('Код').fill('22222');
    await next.click();
    await card.getByText('Подсказка: как в учебнике').waitFor();
    await card.getByLabel('Пароль двухэтапной проверки').fill(password);
    await next.click();
    await card.getByText(/Вы вошли как Анна Учебная/).waitFor();
    // Channels, bots and Saved Messages are not offered.
    assert.deepEqual(await card.locator('.telegram-chats label > span').allTextContents(), ['Мария', 'Релиз 2.4']);
    await card.getByRole('checkbox', { name: /Мария/ }).check();
    await card.getByRole('button', { name: 'Сохранить чаты' }).click();
    await panel.getByText(/Чаты сохранены/).waitFor();
    const [saved] = await page.evaluate(() => window.flow.company.connections.list());
    assert.deepEqual(saved.connection.chats, ['5101']);
    // The new process of the changed connection opens the same session.
    await card.getByRole('button', { name: 'Вход и чаты' }).click();
    await card.getByText(/Вы вошли как Анна Учебная/).waitFor();
    assert.equal(await card.getByRole('checkbox', { name: /Мария/ }).isChecked(), true);
    const session = join(home, 'state/telegram');
    assert.ok((await files(session)).length > 0);
    // Chromium's lock files are links to nowhere while the app runs.
    for (const file of (await files(home)).filter(path => !/\/Singleton\w+$/.test(path))) {
      const content = await readFile(file);
      for (const secret of [phone, password, apiHash]) assert.ok(!content.includes(secret), file);
    }
    await card.getByRole('button', { name: 'Выйти из Telegram' }).click();
    await card.getByRole('button', { name: 'Выйти', exact: true }).click();
    await panel.getByText(/Вы вышли из Telegram/).waitFor();
    assert.deepEqual(await files(session), []);
    await card.getByRole('button', { name: 'Удалить' }).click();
    await card.getByRole('button', { name: 'Удалить' }).click();
    await panel.getByText('Подключение удалено вместе с секретами.').waitFor();
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true });
  }
}, [0]);
