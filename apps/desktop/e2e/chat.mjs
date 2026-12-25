import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stageFourProfiles, verifyRun } from './support/stage-four.mjs';
import { openTab } from './support/navigate.mjs';

stageFourProfiles('replay chat stays offline, preserves a thread across navigation and clears it on logout', { timeout: 60_000 }, async launchDesktop => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-chat-'));
  let desktop;
  try {
    desktop = await launchDesktop(home);
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(8000);
    await page.getByRole('link', { name: 'Обзор', exact: true }).click();
    await page.getByRole('button', { name: 'Проверка связи', exact: true }).click();
    await page.getByRole('button', { name: 'Отправить сообщение' }).click();
    await page.getByText('Связь с тестовым тредом установлена.').waitFor();
    await page.getByRole('link', { name: 'Входящие', exact: true }).click();
    await page.getByRole('link', { name: 'Обзор', exact: true }).click();
    await page.getByText('Связь с тестовым тредом установлена.').waitFor();
    await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill('Продолжить проверку');
    await page.keyboard.press('Enter');
    await page.getByText('Второе сообщение получено в том же треде.').waitFor();
    const { generation } = await page.evaluate(() => window.flow.chat.state('main'));
    for (const text of ['Authorization: Bearer dummy', 'postgres://u:p@ss@host', 'Bearer part:second!last', 'a%3Faccess_token%3Dsynthetic']) {
      await assert.rejects(page.evaluate(input => window.flow.chat.send(input), { threadId: 'main', generation, text }));
    }
    await assert.rejects(page.evaluate(() => window.flow.chat.state('other')));
    await openTab(page, 'Расширения', 'Подключения');
    await page.getByRole('button', { name: 'Выйти' }).click();
    await page.getByRole('button', { name: 'Подключить запись' }).waitFor();
    assert.deepEqual((await page.evaluate(() => window.flow.chat.state('main'))).messages, []);
    await page.getByRole('button', { name: 'Подключить запись' }).click();
    await page.getByRole('link', { name: 'Открыть чат' }).waitFor();
    assert.notEqual((await page.evaluate(() => window.flow.chat.state('main'))).generation, generation);
    await assert.rejects(page.evaluate(input => window.flow.chat.send(input), { threadId: 'main', generation, text: 'Проверка связи' }));
    await desktop.close();
    desktop = undefined;
    await verifyRun(home);
    const folder = join(home, 'logs/sessions');
    const log = await readFile(join(folder, (await readdir(folder))[0]), 'utf8');
    assert.match(log, /turn.completed/);
    assert.doesNotMatch(log, /Проверка связи|тестовым тредом|Bearer dummy/);
    const config = await readFile(join(home, 'state/codex/config.toml'), 'utf8');
    assert.match(config, /cli_auth_credentials_store = "keyring"/);
    assert.equal((await readdir(join(home, 'state/codex'))).includes('auth.json'), false);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
