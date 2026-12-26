import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { companyPackage } from './support/company-package.mjs';
import { launchCompany } from './support/launch.mjs';
import { openTab } from './support/navigate.mjs';

// S8-07, S8-08: the one chat as the released application wires it. A recorded Codex plays the agent, and its questions and
// tool calls go the real way: app-server → host → core → card → person → back. No program of this Mac is touched.
test('the agent sorts the mail with Computer Use: it enters a program and deletes only after the person decided', { timeout: 180_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-livechat-'));
  const app = await companyPackage();
  let desktop;
  try {
    desktop = await launchCompany(home, app);
    let page = await desktop.firstWindow();
    page.setDefaultTimeout(15_000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const codex = async () => (await readFile(join(home, 'state', 'rehearsal.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const log = () => page.getByRole('log', { name: 'Сообщения чата' });
    const say = async text => {
      await page.getByRole('textbox', { name: 'Сообщение' }).fill(text);
      await page.getByRole('button', { name: 'Отправить сообщение' }).click();
    };

    await openTab(page, 'Расширения', 'Codex');
    const card = page.locator('.computer-card');
    await card.getByText('Готово', { exact: true }).waitFor();
    await card.getByText('ChatGPT rehearsal').waitFor();

    await page.getByRole('link', { name: 'Чат', exact: true }).click();
    // One chat: with no process to start there is nothing to choose.
    await page.getByRole('switch', { name: 'Память этого чата' }).waitFor();
    assert.equal(await page.getByRole('combobox', { name: 'Маршрут чата' }).count(), 0);
    await say('Разбери почту');
    const entry = log().getByRole('article', { name: 'Доступ к программе' });
    await entry.getByText('Агент пишет: «Читаю входящие письма»').waitFor();
    await entry.getByText('com.apple.mail').waitFor();
    await log().getByText('Читаю входящие письма…').waitFor();
    // The same card waits in the Inbox.
    await page.getByRole('link', { name: /^Входящие/ }).click();
    await page.getByRole('article', { name: 'Доступ к программе' }).waitFor();
    await page.getByRole('link', { name: 'Чат', exact: true }).click();
    await entry.getByRole('button', { name: 'Только смотреть' }).click();

    // What the agent saw is somebody else's text: the session is not remembered. The list waits for the person.
    const list = log().getByRole('article', { name: 'Подтверждение действия' });
    await list.getByRole('heading', { name: 'Удалить 2 письма' }).waitFor();
    assert.deepEqual(await list.getByRole('listitem').allTextContents(), ['Счёт за ноябрь — Бухгалтерия', 'Скидки недели — Магазин']);
    await log().getByText('Перечень на удаление ждёт вашего решения.').waitFor();
    const memory = page.getByRole('switch', { name: 'Память этого чата' });
    assert.equal(await memory.isDisabled() && !await memory.isChecked(), true);
    assert.deepEqual((await codex()).filter(row => row.asked), [{ asked: 'get_app_state', allowed: true }]);

    // After the decision the agent goes on by itself and answers in Markdown, with a diagram.
    await list.getByRole('button', { name: 'Разрешить' }).click();
    await log().getByText('Ваше решение').waitFor();
    await log().getByRole('heading', { name: 'Готово' }).waitFor();
    assert.equal(await log().getByRole('table').getByRole('row').count(), 3);
    await log().getByRole('img', { name: 'Блок-схема' }).first().waitFor();
    assert.deepEqual((await codex()).filter(row => row.asked).at(-1), { asked: 'press_key', allowed: true });
    assert.equal(await log().getByRole('article', { name: 'Подтверждение действия' }).count(), 0);

    // The permission ended with the answer: the next one asks again, and a refusal is final for it.
    await say('Разбери почту ещё раз');
    await entry.getByRole('button', { name: 'Не разрешать' }).click();
    await log().getByText('Доступа к Почте нет: письма не прочитаны.').waitFor();
    // A stop withdraws the question.
    await say('Подожди');
    await entry.waitFor();
    await page.getByRole('button', { name: 'Остановить' }).click();
    await log().getByText('Ответ остановлен.').waitFor();
    await entry.waitFor({ state: 'detached' });

    // The person decides about a program for good.
    await openTab(page, 'Расширения', 'Codex');
    await card.getByRole('combobox', { name: 'Доступ к программе «Почта»' }).click();
    await page.getByRole('option', { name: 'Никогда' }).click();
    await page.getByRole('link', { name: 'Чат', exact: true }).click();
    await say('Разбери почту снова');
    await log().getByText('Доступа к Почте нет: письма не прочитаны.').nth(1).waitFor();
    assert.equal(await entry.count(), 0);

    // The session comes back after a restart with its decisions, and still is not remembered.
    await desktop.close();
    desktop = await launchCompany(home, app);
    page = await desktop.firstWindow();
    page.setDefaultTimeout(15_000);
    assert.deepEqual(await page.evaluate(() => window.flow.computerUse.apps()), [{ app: 'com.apple.mail', name: 'Почта', policy: 'deny' }]);
    await page.getByRole('link', { name: 'Чат', exact: true }).click();
    await page.getByRole('region', { name: 'Сессии' }).or(page.locator('.sessions')).getByRole('button', { name: /Разбери почту/ }).first().click();
    await log().getByText('Ваше решение').waitFor();
    assert.equal(await page.getByRole('switch', { name: 'Память этого чата' }).isDisabled(), true);
    assert.deepEqual(errors, []);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
