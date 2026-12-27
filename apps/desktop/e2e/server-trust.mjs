import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { answerDialogs, programFile } from './support/mcp-server.mjs';
import { until } from './support/workflow.mjs';

test('a server from a file starts only after the person agreed to its command, and a changed command asks again',
  { timeout: 90_000 }, async () => {
    const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-trust-'));
    const file = join(home, 'mcp/docs.toml');
    const notes = join(home, 'notes');
    let app;
    try {
      app = await launch(home);
      const page = await app.firstWindow();
      page.setDefaultTimeout(15_000);
      const session = await until(page, async () => {
        const chat = await window.flow.chat.state('main');
        return chat.route && { generation: chat.generation };
      });
      // The address of the former settings section leads to the page of the servers.
      await page.evaluate(() => { location.hash = '#/settings?group=mcp'; });
      await page.getByText('Серверов пока нет.').waitFor();
      await writeFile(file, programFile('docs'));
      const card = page.getByRole('article', { name: 'Сервер docs' });
      const button = name => card.getByRole('button', { name, exact: true });
      const state = text => card.locator('header').getByText(text, { exact: true }).waitFor();
      const asked = () => app.evaluate(() => globalThis.questions ?? []);
      await state('Не включён');
      const previous = await page.evaluate(async s => (await window.flow.mcp.list(s)).items[0], session);
      assert.deepEqual([previous.status, previous.tools], ['new', []]);

      await answerDialogs(app, 0);
      await button('Включить').click();
      await card.getByText(/Вы не подтвердили запуск/).waitFor();
      await state('Не включён');
      await answerDialogs(app, 1);
      await button('Включить').click();
      await state('Включён');
      await card.getByRole('combobox', { name: 'Прочитать обращение' }).waitFor();
      for (const name of ['Только читают', 'Меняют данные', 'Не сообщают, что делают']) await card.getByRole('group', { name }).waitFor();
      const questions = await asked();
      assert.equal(questions.length, 2);
      assert.ok(questions[1].includes(process.execPath) && questions[1].includes('mcp-server.mjs') && questions[1].includes(home));
      const report = await page.evaluate(() => window.flow.config.report());
      assert.ok(report.loaded.includes('mcp/docs.toml'));

      // The window cannot switch on what it has not shown, and a new command is a new question.
      await writeFile(file, programFile('docs', '--notes', notes));
      await state('Изменился');
      const { ref, stale } = await page.evaluate(async ({ previous: { path, revision, digest }, session }) => ({ ref: { path, revision, digest },
        stale: await window.flow.mcp.connect({ ...session, path, revision, digest }) }), { previous, session });
      assert.equal(stale.reason, 'stale');
      assert.equal(ref.path, 'mcp/docs.toml');
      assert.equal((await asked()).length, 2);
      await button('Включить снова').click();
      await state('Включён');
      assert.equal((await asked()).length, 3);
      await button('Выключить').click();
      await state('Выключен');
      await button('Включить').click();
      await state('Включён');
      assert.equal((await asked()).length, 3);

      // A broken file is shown with its line, next to the servers that work.
      await writeFile(join(home, 'mcp/broken.toml'), '[mcp_servers.docs]\ncommand="');
      await page.getByRole('alert').filter({ hasText: 'mcp/broken.toml' }).waitFor();
      await state('Включён');
      await rm(join(home, 'mcp/broken.toml'));
      // A key belongs to the keychain: the file only names it.
      await writeFile(file, programFile('docs') + 'env = { FLOW_DEMO_KEY = "${secret:FLOW_DEMO_KEY}" }\n');
      await card.getByLabel('Ключ FLOW_DEMO_KEY').fill('demo-value-7391');
      // The last key goes on to the question and the connection by itself.
      await button('Сохранить ключ').click();
      await state('Включён');
      assert.ok(!(await readFile(file, 'utf8')).includes('demo-value'));
      assert.ok(!JSON.stringify([await asked(), await page.evaluate(s => window.flow.mcp.list(s), session)]).includes('demo-value'));
      await button('Ещё').click();
      await page.getByRole('menuitem', { name: 'Удалить' }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Удалить', exact: true }).click();
      await page.getByText('Серверов пока нет.').waitFor();
      await assert.rejects(readFile(file));
    } finally { try { await app?.close(); } finally { await rm(home, { recursive: true, force: true }); } }
  });
