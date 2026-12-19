import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { readdir } from 'node:fs/promises';
import { exerciseComm } from './support/comm.mjs';
import { until } from './support/workflow.mjs';

const tabs = page => page.getByRole('navigation', { name: 'Входящие' });
const messages = page => tabs(page).getByRole('link', { name: 'Сообщения', exact: true }).click();
const thread = page => page.getByRole('article', { name: 'Беседа' });
const button = (page, name) => page.getByRole('button', { name, exact: true });
const send = 'Одобрить и отправить в учебный канал';
const receipts = home => readdir(join(home, 'state/comm-receipts')).catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return [];
});

test('an inbox decision and the thread share an ID, a saved edit and a single local receipt', { timeout: 60000 },
  () => exerciseComm(async ({ open, home }) => {
    const { page, list, detail } = await open();
    await messages(page);
    await button(page, 'Подключить Mattermost').click();
    await button(page, send).waitFor();
    await tabs(page).getByRole('link', { name: /Нужно ваше решение/ }).click();
    const link = page.locator('.comm-link').filter({ hasText: 'Повторная оплата' });
    const id = await link.getAttribute('data-message');
    await link.getByRole('link', { name: 'Открыть беседу' }).click();
    assert.equal(await thread(page).getAttribute('data-message'), id);
    await thread(page).getByText('Почему так', { exact: true }).click();
    await thread(page).getByText('Связанный процесс · Исправление ошибки Sentry').waitFor();
    const text = 'Проверили повторную оплату. Исправление готово к проверке.';
    await thread(page).getByRole('textbox', { name: 'Текст ответа' }).fill(text);
    assert.equal(await button(page, send).count(), 0);
    await button(page,'Сохранить правку').click();
    await button(page, send).waitFor();
    const edited = await detail(id);
    assert.equal(edited.draft, text);
    assert.deepEqual(await receipts(home), []);
    await button(page, send).click();
    await thread(page).getByRole('region', { name: 'Квитанция' }).waitFor();
    const sent = await detail(id);
    assert.deepEqual(sent.posts.filter(p => p.self).map(p => p.text), [text]);
    assert.deepEqual(sent.receipt.target, edited.target);
    assert.equal(sent.receipt.digest, edited.digest);
    assert.equal((await list()).pending, 1);
    assert.equal((await receipts(home)).length, 1);
    const reopened = await open();
    await tabs(reopened.page).getByRole('link', { name: 'История', exact: true }).click();
    await reopened.page.locator('.comm-link').filter({ hasText: 'Повторная оплата' }).getByRole('link').click();
    await thread(reopened.page).getByText(text, { exact: true }).waitFor();
    assert.deepEqual((await reopened.detail(id)).receipt, sent.receipt);
    assert.equal((await receipts(home)).length, 1);
  }));

test('rejecting a conversation in the UI never invokes the simulator', { timeout: 60000 },
  () => exerciseComm(async ({ open, home }) => {
    const { page, session } = await open();
    await messages(page);
    await button(page, 'Подключить Mattermost').click();
    await button(page, send).waitFor();
    const id = await thread(page).getAttribute('data-message');
    await button(page,'Отклонить').click();
    await until(page, async input => (await window.flow.comms.get(input)).status === 'rejected',{ ...session,id });
    assert.deepEqual(await receipts(home), []);
  }));
