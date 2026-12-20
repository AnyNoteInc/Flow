import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { launch } from './support/launch.mjs';
import { card, teamCore } from './support/team-core.mjs';

async function files(folder) {
  const found = [];
  for (const name of await readdir(folder, { recursive: true })) {
    const path = join(folder, name);
    if ((await stat(path)).isFile()) found.push(path);
  }
  return found;
}

test('enrolls the desktop through settings, decides a team card and shows when the server is gone',
  { timeout: 180_000 }, async () => {
    const root = await realpath(tmpdir());
    const home = await mkdtemp(join(root, 'flow-teammode-'));
    const serverHome = await mkdtemp(join(root, 'flow-teamcore-'));
    let core;
    let app;
    try {
      core = await teamCore(serverHome);
      // S5-11: the device token the core hands out is a canary for everything the desktop writes.
      const issued = [];
      const enroll = core.store.enroll;
      core.store.enroll = (...args) => {
        const result = enroll(...args);
        if (result) issued.push(result.token);
        return result;
      };
      await mkdir(join(home, 'state'), { recursive: true });
      // `pnpm stand up` puts the stand's certificate here; the person never chooses it.
      await writeFile(join(home, 'state', 'team-ca.pem'), core.cert);
      app = await launch(home);
      let page = await app.firstWindow();
      page.setDefaultTimeout(20_000);
      await page.getByRole('link', { name: 'Настройки', exact: true }).click();
      await page.getByRole('button', { name: 'Режим развёртывания', exact: true }).click();
      const modes = page.getByRole('group', { name: 'Режим' });
      assert.equal(await modes.getByRole('button', { name: 'Соло' }).getAttribute('aria-pressed'), 'true');
      assert.equal(await modes.getByRole('button', { name: 'Команда' }).isDisabled(), true);

      await page.getByLabel('Адрес сервера').fill(core.address.slice(0, -1));
      await page.getByLabel('Код приглашения').fill('ABCD-EFGH-JKMN-PQRS');
      await page.getByRole('button', { name: 'Подключить устройство' }).click();
      await page.getByText('Код приглашения не подошёл').waitFor();
      const code = core.store.issueCode({ id: core.store.userId('Анна'), name: 'Анна' }, 24);
      await page.getByLabel('Код приглашения').fill(code.toLowerCase());
      await page.getByRole('button', { name: 'Подключить устройство' }).click();
      await page.getByRole('button', { name: 'Отключить устройство' }).waitFor();
      assert.equal(core.store.devices().length, 1);

      await modes.getByRole('button', { name: 'Команда' }).click();
      await page.getByText('Подключено · Анна · сервер 0.1.0').waitFor();
      const view = await page.evaluate(() => window.flow.team.status());
      assert.equal(JSON.stringify(view).includes('flt_'), false);

      const created = card(core);
      await page.evaluate(() => { location.hash = '#/inbox'; });
      const article = page.getByRole('article', { name: 'Сервер команды · Одобрение на стенде' });
      await article.getByText('Две ошибки повторяют сбой оплаты.').waitFor();
      await article.getByText('Отчёт агента').waitFor();
      await article.getByRole('button', { name: 'Одобрить' }).click();
      await page.getByText('Решение отправлено: одобрено.').waitFor();
      assert.equal(core.store.inbox.get(created.id)?.status, 'approved');

      // S5-11: what the desktop hands out after team work: the settings export, a group export,
      // a backup of flow.db and the support archive of this session.
      const written = await page.evaluate(async () => [await window.flow.settings.export(), await window.flow.settings.exportGroup('data'),
        await window.flow.settings.backup(), await window.flow.logs.exportForSupport('current')]);
      assert.match(written[3], /^logs\/support\/.+\.tar\.gz$/);

      // The server goes away: a banner says what stops working, personal processes stay.
      await core.server.close();
      const banner = page.getByRole('alert').filter({ hasText: 'Сервер команды недоступен' });
      await banner.getByText('Нет связи с сервером команды.').waitFor();
      await banner.getByText('Личные процессы продолжают работать').waitFor();

      // The choice survives a restart. The QA build keeps the device key only in memory,
      // so after the restart the server is told no key and the banner asks to enroll again.
      await app.close();
      app = undefined;
      // Only the reference to the token is stored: rule 8 on the desktop.
      const database = (await files(home)).filter(path => /\/flow\.db(?:-wal)?$/.test(path));
      const stored = (await Promise.all(database.map(path => readFile(path)))).map(bytes => bytes.toString('utf8')).join('');
      assert.match(stored, /"credential":"\$\{secret:team-device\}"/);
      app = await launch(home);
      page = await app.firstWindow();
      page.setDefaultTimeout(20_000);
      const again = page.getByRole('alert').filter({ hasText: 'Сервер команды недоступен' });
      await again.getByText('Подключите устройство заново').waitFor();
      await again.getByRole('link', { name: 'Режим развёртывания' }).click();
      assert.equal(await page.getByRole('group', { name: 'Режим' }).getByRole('button', { name: 'Команда' })
        .getAttribute('aria-pressed'), 'true');
      await page.getByRole('button', { name: 'Отключить устройство' }).click();
      await page.getByRole('group', { name: 'Режим' }).getByRole('button', { name: 'Команда' }).and(page.locator('[disabled]')).waitFor();
      await again.waitFor({ state: 'detached' });
      await app.close();
      app = undefined;

      // The device token, the one-time code and the resume address never land in the profile,
      // exports, backups or the support archive (opened from gzip).
      assert.equal(issued.length, 1);
      // The resume address of the card (its signature) stays on the server; the word «webhook-waiting»
      // itself is in the shared schema and so in compiled code caches.
      const canaries = [issued[0], code, code.toLowerCase(), '?signature=' + 'e'.repeat(64)];
      const profile = await files(home);
      for (const name of written) assert.ok(profile.some(path => path.endsWith(name)), name);
      for (const path of profile) {
        for (const canary of canaries) assert.equal(path.includes(canary), false, 'a file name holds a canary');
        const raw = await readFile(path);
        const views = [raw];
        if (raw[0] === 0x1f && raw[1] === 0x8b) views.push(gunzipSync(raw));
        for (const view of views) {
          const text = view.toString('latin1');
          assert.doesNotMatch(text, /flt_[A-Za-z0-9_-]{43}/, path);
          for (const canary of canaries) assert.equal(text.includes(canary), false, path);
        }
      }
    } finally {
      await app?.close().catch(() => undefined);
      await core?.server.close().catch(() => undefined);
      core?.store.close();
      await rm(home, { recursive: true, force: true });
      await rm(serverHome, { recursive: true, force: true });
    }
  });
