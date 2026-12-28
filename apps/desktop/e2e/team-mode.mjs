import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { launch } from './support/launch.mjs';
import { card, teamCore } from './support/team-core.mjs';
import { joinTeam, teamState } from './support/team-device.mjs';

async function files(folder) {
  const found = [];
  for (const name of await readdir(folder, { recursive: true })) {
    const path = join(folder, name);
    if ((await stat(path)).isFile()) found.push(path);
  }
  return found;
}

test('enrolls the desktop with a one-time code, decides a team card and reports when the server is gone',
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
      await page.locator('h1').waitFor();
      const before = await page.evaluate(() => window.flow.team.status());
      assert.deepEqual([before.mode, before.enrolled], ['solo', false]);
      await assert.rejects(page.evaluate(() => window.flow.team.mode('team')));

      const refused = await page.evaluate(input => window.flow.team.enroll(input), { server: core.address, code: 'ABCD-EFGH-JKMN-PQRS' });
      assert.deepEqual([refused.enrolled, refused.problem], [false, 'code']);
      const code = core.store.issueCode({ id: core.store.userId('Анна'), name: 'Анна' }, 24);
      const view = await joinTeam(page, core.address, code);
      assert.equal(core.store.devices().length, 1);
      assert.deepEqual([view.mode, view.status.user.name, view.status.version], ['team', 'Анна', '0.1.0']);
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

      // The server goes away: the core reports it and keeps the team mode.
      await core.server.close();
      assert.equal((await teamState(page, 'unreachable')).mode, 'team');

      // The choice survives a restart. The QA build keeps the device key only in memory,
      // so after the restart the core has no key to show and the device has to enroll again.
      await app.close();
      app = undefined;
      // Only the reference to the token is stored: rule 8 on the desktop.
      const database = (await files(home)).filter(path => /\/flow\.db(?:-wal)?$/.test(path));
      const stored = (await Promise.all(database.map(path => readFile(path)))).map(bytes => bytes.toString('utf8')).join('');
      assert.match(stored, /"credential":"\$\{secret:team-device\}"/);
      app = await launch(home);
      page = await app.firstWindow();
      page.setDefaultTimeout(20_000);
      await page.locator('h1').waitFor();
      assert.equal((await teamState(page, 'unauthorized')).mode, 'team');
      const forgotten = await page.evaluate(() => window.flow.team.forget());
      assert.deepEqual([forgotten.mode, forgotten.enrolled, forgotten.status.state], ['solo', false, 'solo']);
      await app.close();
      app = undefined;

      // The device token, the one-time code and the resume address never land in the profile,
      // exports, backups or the support archive (opened from gzip).
      assert.equal(issued.length, 1);
      // The resume address of the card (its signature) stays on the server; the word «webhook-waiting»
      // itself is in the shared schema and so in compiled code caches.
      const canaries = [issued[0], code, '?signature=' + 'e'.repeat(64)];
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
