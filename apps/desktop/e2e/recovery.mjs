import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { openTab } from './support/navigate.mjs';

// All responses below are synthetic. Replace IPC handlers only in this disposable
// application process so delivery order can be controlled without a real account.
test('UI prefers fresh notifications, scopes errors to the matching request and recovers after retry', {
  timeout: 60_000,
}, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-recovery-'));
  let desktop;
  try {
    desktop = await launch(home);
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(8_000);
    const nav = page.getByRole('navigation', { name: 'Основная навигация' });
    const go = label => nav.getByRole('link', { name: label, exact: true }).click();
    await page.getByRole('heading', { name: 'Входящие', level: 1 }).waitFor();
    const state = await page.evaluate(async () => ({
      computer: await window.flow.computerUse.status(),
      chat: await window.flow.chat.state('main'),
    }));
    const notify = (channel, data) => desktop.evaluate(({ BrowserWindow }, { channel, data }) => {
      BrowserWindow.getAllWindows()[0].webContents.send(channel, data);
    }, { channel, data });
    const now = new Date().toISOString();
    const run = {
      id: randomUUID(), workflowId: 'engine-check', priority: 0, status: 'completed', createdAt: now, startedAt: now, finishedAt: now,
      event: { source: 'manual', key: 'sample', project: 'test', title: 'Тестовая задача', time: now },
    };
    await desktop.evaluate(({ ipcMain }, { computer, run }) => {
      const replace = (name, handler) => { ipcMain.removeHandler(name); ipcMain.handle(name, handler); };
      const delayed = () => new Promise(resolve => { globalThis.finishReply = resolve; });
      const ok = value => ({ ok: true, value });
      let first = true;
      replace('computerUse.status', () => {
        if (!first) return delayed();
        first = false;
        return ok(computer);
      });
      replace('chat.state', () => ({ ok: false }));
      replace('chat.cancel', () => ({ ok: false }));
      replace('settings.set', delayed);
      let failList = true;
      replace('runs.list', () => failList ? { ok: false } : ok([run]));
      replace('runs.get', () => failList ? ok({ ...run, controlRevision: 0, steps: [] }) : { ok: false });
      globalThis.switchFailure = () => { failList = false; };
    }, { computer: state.computer, run });

    await openTab(page, 'Расширения', 'Подключения');
    const refresh = page.getByRole('button', { name: 'Обновить статус' });
    await page.locator('.connection-notice').waitFor();
    for (const reply of [{ ok: false }, { ok: true, value: state.computer }]) {
      await refresh.click();
      await page.getByRole('button', { name: 'Проверяем…' }).waitFor();
      await notify('computerUse.changed', { ...state.computer, reason: 'ready', mcpReady: true, pluginInstalled: true, pluginEnabled: true });
      await page.locator('.connection-notice[data-ready=true]').waitFor();
      await desktop.evaluate((_electron, value) => globalThis.finishReply(value), reply);
      await refresh.waitFor();
      assert.equal(await page.locator('.connection-notice').getAttribute('data-ready'), 'true');
      assert.equal(await page.locator('.computer-card [role=alert]').count(), 0);
    }
    await go('Обзор');
    await page.getByText(/Не удалось открыть чат/).waitFor();
    await notify('chat.changed', { ...state.chat, busy: true });
    await page.getByRole('button', { name: 'Остановить' }).click();
    await page.getByText(/Не удалось подтвердить остановку/).waitFor();
    assert.equal(await page.getByText(/Не удалось отправить/).count(), 0);
    const uncertain = { ...state.chat, busy: false, error: 'cancelUnconfirmed' };
    await notify('chat.changed', uncertain);
    await page.getByText(/Связь с этим тредом закрыта/).waitFor();
    assert.equal(await page.getByText('Ответ остановлен.').count(), 0);
    await desktop.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('chat.cancel');
      ipcMain.handle('chat.cancel', event => new Promise(resolve => {
        globalThis.failCancel = () => resolve({ ok: false });
        event.sender.send('chat.changed', globalThis.uncertain);
      }));
    });
    await desktop.evaluate((_electron, value) => { globalThis.uncertain = value; }, uncertain);
    await notify('chat.changed', { ...state.chat, busy: true });
    await page.getByRole('button', { name: 'Остановить' }).click();
    await page.getByText(/Связь с этим тредом закрыта/).waitFor();
    await desktop.evaluate(() => globalThis.failCancel());
    await page.getByRole('button', { name: 'Отправить сообщение' }).waitFor();
    assert.equal(await page.getByText('Ответ остановлен.').count(), 0);
    await notify('chat.changed', state.chat);
    await page.getByRole('button', { name: 'Отправить сообщение' }).waitFor();
    await page.locator('.chat-shell [role=alert]').waitFor({ state: 'hidden' });
    const input = page.getByRole('textbox', { name: 'Сообщение' });
    await input.fill('Черновик предыдущего собеседника');
    await notify('chat.changed', { ...state.chat, generation: state.chat.generation + 1 });
    await page.waitForFunction(() => document.querySelector('.composer textarea').value === '');
    assert.equal(await input.inputValue(), '');

    await go('Настройки');
    await page.getByRole('button', { name: 'Тёмная', exact: true }).click();
    await page.getByText('Сохраняем…').waitFor();
    await page.getByRole('button', { name: 'Данные и журналы' }).click();
    await desktop.evaluate(() => globalThis.finishReply({ ok: false }));
    await page.getByText('Изменения сохраняются автоматически').waitFor();
    assert.equal(await page.locator('[data-state=failed]').count(), 0);

    await page.evaluate(id => { location.hash = '#/processes?run=' + id; }, run.id);
    await page.getByText('Не удалось прочитать историю прогонов.').waitFor();
    await page.getByRole('heading', { name: 'Тестовая задача' }).waitFor();
    await desktop.evaluate(() => globalThis.switchFailure());
    await page.getByRole('button', { name: 'Повторить', exact: true }).click();
    await page.getByText('Не удалось загрузить выбранный прогон.').waitFor();
    await page.getByText('Не удалось прочитать историю прогонов.').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.run-detail').count(), 0);

    const line = {
      session: randomUUID(), seq: 1, ts: now, source: 'core', level: 'info', run: run.id,
      msg: 'Новое событие', event: 'test.recovered', data: { stepId: '\ud800' },
    };
    await desktop.evaluate(({ ipcMain }, line) => {
      ipcMain.removeHandler('logs.query');
      let fail = true;
      ipcMain.handle('logs.query', () => {
        if (!fail) return { ok: true, value: [line] };
        fail = false;
        return { ok: false };
      });
    }, line);
    await go('Журналы');
    await page.getByText('Не удалось прочитать журнал.').waitFor();
    await notify('log.append', { ...line, msg: 'Запоздалое событие', seq: 2 });
    await page.getByRole('button', { name: 'Повторить', exact: true }).click();
    const event = page.getByRole('link', { name: line.msg });
    await event.waitFor();
    assert.equal(await event.getAttribute('href'), '#/processes?run=' + run.id);
    assert.equal(await page.getByText('Запоздалое событие').count(), 0);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
