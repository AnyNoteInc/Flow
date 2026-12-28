import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { sessionUndoMs } from '@flow/shared';
import { launch } from './support/launch.mjs';
import { becomes } from './support/becomes.mjs';

const shots = process.env.FLOW_E2E_SHOTS;

test('chat sessions are listed, searched, continued, renamed, pinned, archived and deleted with an undo', { timeout: 150_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-sessions-'));
  let desktop;
  try {
    let page;
    const start = async () => {
      desktop = await launch(home);
      page = await desktop.firstWindow();
      page.setDefaultTimeout(8000);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.getByRole('link', { name: 'Чат', exact: true }).click();
      await page.getByRole('combobox', { name: 'Маршрут чата' }).waitFor();
    };
    const shot = async name => { if (shots) await page.screenshot({ path: join(shots, name + '.png'), scale: 'css' }); };
    await start();
    const list = () => page.getByRole('region', { name: 'Сессии' });
    const row = title => list().getByRole('button', { name: new RegExp('^' + title) });
    const act = async (title, action) => {
      await list().getByRole('button', { name: 'Действия с сессией «' + title + '»' }).click();
      await page.getByRole('menuitem', { name: action, exact: true }).click();
    };
    const say = async (text, count) => {
      await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill(text);
      await page.getByRole('button', { name: 'Отправить сообщение' }).click();
      await becomes(page, async n => {
        const { busy, messages } = await window.flow.chat.state('main');
        return !busy && messages.length === n;
      }, count);
    };
    const titles = () => list().locator('.session-open > span').allInnerTexts();
    // The list is read again after each change, so its rows follow the chat with a short delay.
    const listed = async expected => {
      await page.waitForFunction(names => JSON.stringify([...document.querySelectorAll('.session-open > span')].map(row => row.innerText)) === JSON.stringify(names),
        expected).catch(() => {});
      assert.deepEqual(await titles(), expected);
    };
    const heading = () => page.locator('.chat-title h2').innerText();
    const stored = (sql, ...values) => {
      const runtime = new Database(join(home, 'state/runtime.db'), { readonly: true, fileMustExist: true });
      try { return runtime.prepare(sql).pluck().all(...values); } finally { runtime.close(); }
    };

    // A new session of an idle profile has nothing to report: no empty tiles.
    await list().getByText('Здесь появятся ваши сессии.').waitFor();
    await page.getByRole('heading', { name: 'Начните разговор' }).waitFor();
    assert.equal(await page.getByRole('group', { name: 'Сводка' }).count(), 0);
    assert.equal(await heading(), 'Новая сессия');
    await shot('sessions-new');

    await say('Показывай суммы в рублях', 2);
    assert.equal(await heading(), 'Показывай суммы в рублях');
    assert.equal(await page.getByRole('region', { name: 'Ждут вас' }).count(), 0);
    await list().getByRole('button', { name: 'Новая сессия' }).click();
    await say('Проверка связи', 2);
    await listed(['Проверка связи', 'Показывай суммы в рублях']);

    // The earlier session goes on where it stopped.
    await row('Показывай суммы').click();
    await page.getByRole('article').filter({ hasText: 'Показывай суммы в рублях' }).first().waitFor();
    assert.equal(await row('Показывай суммы').getAttribute('aria-current'), 'true');
    await say('Проверка связи', 4);
    await act('Показывай суммы в рублях', 'Переименовать');
    await page.getByRole('textbox', { name: 'Название сессии' }).fill('Валюта в отчётах');
    await page.keyboard.press('Enter');
    await row('Валюта в отчётах').waitFor();
    assert.equal(await heading(), 'Валюта в отчётах');
    await act('Проверка связи', 'Закрепить');
    await list().getByRole('group', { name: 'Закреплённые' }).getByRole('button', { name: /^Проверка связи/ }).waitFor();
    await listed(['Проверка связи', 'Валюта в отчётах']);
    await list().getByRole('button', { name: 'Действия с сессией «Проверка связи»' }).click();
    await page.getByRole('menuitem', { name: 'Открепить' }).waitFor();
    await shot('sessions-menu');
    await page.keyboard.press('Escape');

    // The search looks at the messages and does not depend on the case of Russian letters.
    await list().getByRole('searchbox', { name: 'Найти сессию' }).fill('СУММЫ В');
    await page.waitForFunction(() => document.querySelectorAll('.session-open').length === 1);
    await listed(['Валюта в отчётах']);
    await list().getByRole('searchbox', { name: 'Найти сессию' }).fill('нет такого');
    await list().getByText('Ничего не найдено.').waitFor();
    await list().getByRole('searchbox', { name: 'Найти сессию' }).fill('');
    await row('Валюта в отчётах').waitFor();

    await act('Проверка связи', 'В архив');
    await page.waitForFunction(() => document.querySelectorAll('.session-open').length === 1);
    await list().getByRole('button', { name: 'Архив', exact: true }).click();
    await act('Проверка связи', 'Вернуть из архива');
    await list().getByText('В архиве пусто.').waitFor();
    await list().getByRole('button', { name: 'К сессиям' }).click();
    await row('Проверка связи').waitFor();

    // Removing the open session starts a new one; the undo brings the text back.
    await act('Валюта в отчётах', 'Удалить');
    await list().getByText('Сессия удалена').waitFor();
    assert.equal(await heading(), 'Новая сессия');
    await listed(['Проверка связи']);
    await shot('sessions-undo');
    await list().getByRole('button', { name: 'Вернуть', exact: true }).click();
    await row('Валюта в отчётах').click();
    await becomes(page, async () => (await window.flow.chat.state('main')).messages.length === 4);

    // A restart keeps the sessions and finishes a deletion that was under way.
    await act('Проверка связи', 'Удалить');
    await list().getByText('Сессия удалена').waitFor();
    const [removed] = stored("SELECT id FROM threads WHERE source='chat' AND removed_at IS NOT NULL");
    const codexThreads = stored('SELECT id FROM codex_threads WHERE thread_id=?', removed);
    assert.ok(codexThreads.length >= 1, 'The session has a Codex thread');
    await desktop.close();
    await start();
    await row('Валюта в отчётах').click();
    await page.getByRole('article').filter({ hasText: 'Показывай суммы в рублях' }).first().waitFor();
    await listed(['Валюта в отчётах']);
    await say('Проверка связи', 6);
    // After the time to undo, the text of the deleted session leaves runtime.db, and its Codex threads leave the list of
    // threads to delete only once the host's thread/delete was answered.
    for (let i = 0; i < (sessionUndoMs + 20_000) / 250 && (stored('SELECT id FROM threads WHERE id=?', removed).length ||
      stored('SELECT id FROM codex_threads WHERE thread_id=?', removed).length); i++) await delay(250);
    assert.deepEqual(stored('SELECT id FROM threads WHERE id=?', removed), []);
    assert.deepEqual(stored('SELECT id FROM messages WHERE thread_id=?', removed), []);
    assert.deepEqual(stored('SELECT id FROM chat_requests WHERE thread_id=?', removed), []);
    assert.deepEqual(stored('SELECT thread_id FROM codex_threads WHERE id IN (' + codexThreads.map(() => '?').join() + ')', ...codexThreads), []);

    // The model and the effort count from the next message and stay with the session.
    const picker = () => page.getByRole('button', { name: 'Модель и усилие' });
    const chosen = () => page.evaluate(async () => (await window.flow.chat.state('main')).model);
    assert.equal(await picker().innerText().then(text => text.replace(/\s+/g, ' ')), 'Запись · обычная среднее');
    await picker().click();
    await page.getByRole('menuitemradio', { name: /^Запись · подробная/ }).click();
    await page.getByRole('menuitemradio', { name: /^Очень высокое/ }).click();
    await becomes(page, async () => (await window.flow.chat.state('main')).model?.effort === 'xhigh');
    await shot('sessions-model');
    await page.keyboard.press('Escape');
    assert.deepEqual(await chosen(), { model: 'replay-deep', effort: 'xhigh' });
    const context = () => page.getByRole('button', { name: /^Контекст сессии/ });
    assert.match(await context().getAttribute('aria-label'), /тыс\. из 200 тыс\. токенов$/);
    await context().click();
    const panel = () => page.getByRole('complementary', { name: 'Рабочая панель' });
    assert.equal(await panel().getByRole('tab', { name: 'Контекст' }).getAttribute('aria-selected'), 'true');
    await panel().getByText('Не подключён').waitFor();
    await panel().getByText('Нет, только переписка').waitFor();
    await shot('sessions-context');
    // The row under the message stays one line, and the last answer stays in view beside the panel.
    const middle = async item => { const { y, height } = await item.boundingBox(); return Math.round(y + height / 2); };
    assert.equal(await middle(picker()), await middle(page.getByRole('button', { name: 'Отправить сообщение' })));
    const inside = () => page.evaluate(() => {
      const chat = document.querySelector('.chat-shell').getBoundingClientRect();
      return [...document.querySelectorAll('.composer, .composer button, .chat-content article')].every(item => {
        const { left, right } = item.getBoundingClientRect();
        return left >= chat.left && right <= chat.right;
      });
    });
    assert.equal(await inside(), true);
    assert.equal(await page.evaluate(() => {
      const log = document.querySelector('.chat-content').getBoundingClientRect();
      return [...document.querySelectorAll('.chat-content article')].at(-1).getBoundingClientRect().bottom <= log.bottom + 1;
    }), true);
    await page.keyboard.press('Escape');
    assert.equal(await panel().count(), 0);
    assert.equal(await context().evaluate(button => button === document.activeElement), true);
    await desktop.close();
    await start();
    await row('Валюта в отчётах').click();
    await becomes(page, async () => (await window.flow.chat.state('main')).messages.length === 6);
    assert.deepEqual(await chosen(), { model: 'replay-deep', effort: 'xhigh' });
    // The core knows the session a moment before the screen has drawn it.
    await page.getByRole('button', { name: /^Контекст сессии: .*из 200 тыс\. токенов$/ }).waitFor();
    await list().getByRole('button', { name: 'Новая сессия' }).click();
    await becomes(page, async () => (await window.flow.chat.state('main')).messages.length === 0);
    assert.equal(await chosen(), undefined);
    await row('Валюта в отчётах').click();
    await becomes(page, async () => (await window.flow.chat.state('main')).messages.length === 6);

    // In a narrow window the list lies over the chat and leaves after a choice.
    await page.setViewportSize({ width: 860, height: 600 });
    // The conversation is longer than the window: it scrolls inside, the message field stays in view.
    const fits = () => page.evaluate(() => {
      const main = document.querySelector('main');
      const field = document.querySelector('.composer').getBoundingClientRect();
      return main.scrollWidth <= main.clientWidth && main.scrollHeight <= main.clientHeight && field.bottom <= innerHeight;
    });
    await page.waitForFunction(() => document.querySelector('.chat-content').scrollHeight > document.querySelector('.chat-content').clientHeight);
    assert.equal(await fits(), true);
    await shot('sessions-narrow-list');
    await list().getByRole('button', { name: 'Скрыть список сессий' }).click();
    assert.equal(await list().count(), 0);
    await shot('sessions-narrow');
    assert.equal(await inside(), true);
    await context().click();
    await panel().waitFor();
    await shot('sessions-narrow-context');
    assert.equal(await fits(), true);
    await panel().getByRole('button', { name: 'Закрыть панель' }).click();
    await page.getByRole('button', { name: 'Показать список сессий' }).click();
    await list().getByRole('button', { name: 'Новая сессия' }).click();
    await becomes(page, async () => (await window.flow.chat.state('main')).messages.length === 0);
    assert.equal(await list().count(), 0);
    await shot('sessions-narrow-new');
    assert.equal(await fits(), true);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
});
