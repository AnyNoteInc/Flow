import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { launch } from './support/launch.mjs';

const revision = ({ runId, threadId, revision }) => ({ runId, threadId, revision });
async function until(page, probe, input) {
  for (let count = 0; count < 200; count++) {
    const value = await page.evaluate(probe, input);
    if (value) return value;
    await delay(120);
  }
  const summary = await page.evaluate(async () => (await window.flow.runs.list()).map(row => row.status));
  assert.fail('Screen transition timed out ' + summary.join(', '));
}

test('requests scoped replay permission, protects the profile and reveals only recorded evidence', {
  timeout: 120_000, skip: !['darwin', 'win32'].includes(process.platform),
}, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-browser-'));
  let app;
  try {
    app = await launch(home, { engine: true, sentry: true });
    const page = await app.firstWindow();
    page.setDefaultTimeout(20_000);
    // A completed run may leave a separate memory proposal in the Inbox.
    // Track only the payment decision, including its scoped screen request.
    const payment = page.getByRole('article', { name: 'Повторная оплата', exact: true });
    const pending = () => page.evaluate(() => window.flow.inbox.list({ status: 'pending' }));
    await payment.getByRole('button', { name: 'Принять' }).waitFor({ timeout: 60_000 });
    assert.equal((await pending())[0].content.verification.mode, 'skipped');
    await payment.getByRole('button', { name: 'Отклонить' }).click();
    await payment.waitFor({ state: 'detached' });

    const screen = page.getByRole('button', { name: 'Запустить с показом экрана' });
    const allow = payment.getByRole('button', { name: 'Разрешить' });
    await screen.click();
    await allow.waitFor();
    const [permission] = await pending();
    assert.equal(permission.content.kind, 'computer');
    const invalid = { id: permission.id, version: permission.version, digest: permission.digest, decision: 'edit', patch: 'ok' };
    await assert.rejects(page.evaluate(command => window.flow.inbox.decide(command), invalid));
    await payment.getByRole('button', { name: 'Отклонить' }).click();
    await payment.getByText(/Вы отклонили доступ/).waitFor();
    assert.deepEqual(await readdir(join(home, 'state/browser')), []);
    assert.deepEqual(await readdir(join(home, 'state/runs')), []);
    await payment.getByRole('button', { name: 'Отклонить' }).click();
    await payment.waitFor({ state: 'detached' });

    assert.deepEqual(await pending(), []);
    const proposal = page.getByRole('article', { name: 'Предложение памяти' }).first();
    await proposal.waitFor();
    await page.evaluate(() => window.flow.settings.set('data', { workspace: 'workspace-alt' }));
    await screen.click();
    await allow.waitFor();
    const [accepted] = await pending();
    assert.equal(accepted.content.kind, 'computer');
    assert.deepEqual(await readdir(join(home, 'workspace-alt/worktrees')), [accepted.runId]);
    await page.evaluate(() => window.flow.settings.set('data', { workspace: 'workspace' }));
    const thread = accepted.content.threadId;
    const status = () => page.evaluate(id => window.flow.screen.status(id), accepted.runId);
    await allow.click();
    const panel = page.getByRole('region', { name: 'Экран агента' });
    const control = panel.getByRole('button', { name: 'Перехватить управление' });
    await control.waitFor();
    const current = await status();
    assert.equal(current.threadId, thread);
    await assert.rejects(page.evaluate(id => window.flow.screen.release(id), revision(current)));
    await assert.rejects(page.evaluate(id => window.flow.screen.takeover(id), { ...revision(current), threadId: permission.content.threadId }));
    await assert.rejects(page.evaluate(() => window.flow.screen.takeover('../unsafe')), /INVALID_REQUEST/);
    await control.click();
    const handBack = panel.getByRole('button', { name: 'Вернуть управление' });
    await handBack.waitFor();
    await assert.rejects(page.evaluate(id => window.flow.screen.takeover(id), revision(current)));
    const paused = await status();
    assert.equal(paused.state, 'paused');
    assert.deepEqual((await page.evaluate(() => window.flow.runs.overview())).screen, { runId: accepted.runId, manual: true });
    const config = await app.evaluate(({ BrowserWindow, session }) => {
      const view = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().startsWith('flow://staging/'));
      const prefs = view.webContents.getLastWebPreferences();
      return {
        visible: view.isVisible(), javascript: prefs.javascript, sandbox: prefs.sandbox,
        contextIsolation: prefs.contextIsolation, node: prefs.nodeIntegration, preload: !!prefs.preload,
        separate: view.webContents.session !== session.defaultSession,
        folder: view.webContents.session.storagePath,
      };
    });
    assert.ok(config.folder.startsWith(join(home, 'state/browser/')));
    const { folder, ...security } = config;
    assert.deepEqual(security, { visible: true, javascript: false, sandbox: true, contextIsolation: true,
      node: false, preload: false, separate: true });
    // No synthetic keyboard/mouse events are sent to a user application.
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find(w => w.webContents.getURL().startsWith('flow://staging/')).close();
    });
    await page.setViewportSize({ width: 860, height: 600 });
    assert.equal(await page.locator('main').evaluate(main => main.scrollWidth <= main.clientWidth), true);
    assert.equal((await status()).revision, paused.revision);
    await handBack.click();
    // Request control immediately after the host confirms the continuation.
    await control.click();
    await handBack.waitFor();
    await handBack.click();
    await panel.getByText(/Дважды нажал/).waitFor();
    await control.click();
    await handBack.waitFor();
    await assert.rejects(page.evaluate(command => window.flow.screen.release(command), revision(paused)));
    assert.equal((await status()).state, 'paused');
    await handBack.click();
    await panel.getByText('Завершено', { exact: true }).waitFor({ timeout: 35_000 });
    const finished = await status();
    assert.equal(finished.threadId, thread);
    assert.equal(finished.actions.filter(line => line.includes('Управление передано')).length, 3);
    assert.equal(finished.actions.filter(line => line.includes('Управление возвращено')).length, 3);
    assert.ok(finished.actions.at(-1).includes('один заказ'));
    await assert.rejects(page.evaluate(id => window.flow.screen.release(id), revision(paused)));
    await page.getByRole('link', { name: 'Перейти во «Входящие»' }).click();
    const before = payment.getByRole('button', { name: 'Перед оплатой' });
    await before.waitFor();
    await before.click();
    const dialog = page.getByRole('dialog', { name: 'Перед оплатой' });
    await dialog.waitFor();
    assert.equal(await dialog.locator('img').evaluate(img => img.naturalWidth), 900);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    const [change] = await pending();
    assert.equal(change.content.verification.mode, 'replay');
    const [a, b] = change.content.verification.screenshots;
    assert.notEqual(a.digest, b.digest);
    assert.equal((await readdir(join(home, 'state/browser'))).length, 1);
    const directory = join(home, 'state/runs', change.runId);
    const prefix = change.content.round + '-';
    assert.deepEqual((await readdir(directory)).sort(), [prefix + 'after.png', prefix + 'before.png']);
    const base = { id: change.id, version: change.version, digest: change.digest };
    const preview = request => page.evaluate(value => window.flow.inbox.preview(value), { ...base, ...request });
    await assert.rejects(preview({ key: 'before', digest: 'f'.repeat(64) }));
    assert.match(await preview({ id: change.id, key: 'after' }), /^data:image\/png;base64,iVBOR/);
    await assert.rejects(preview({ id: permission.id, key: 'before' }));
    await assert.rejects(preview({ id: change.id, key: '../flow.db' }), /INVALID_REQUEST/);
    await assert.rejects(preview({ id: change.id, path: 'state/runtime.db', key: 'before' }), /INVALID_REQUEST/);
    await writeFile(join(directory, prefix + 'before.png'), Buffer.from('changed'));
    await assert.rejects(preview({ id: change.id, key: 'before' }));
    await assert.rejects(page.evaluate(value => window.flow.inbox.decide(value), { ...base, decision: 'approve' }));
    assert.equal((await pending())[0].id, change.id);
    await payment.getByRole('button', { name: 'Отклонить' }).click();
    await payment.waitFor({ state: 'detached' });
    assert.deepEqual(await pending(), []);
    assert.ok(await proposal.isVisible());
    assert.equal((await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)), 1);
    await app.close();
    app = undefined;
    assert.deepEqual(await readdir(join(home, 'state/browser')), []);
  } finally {
    await app?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});


test('two agent slots never own the screen together and cancellation frees a paused tester', {
  timeout: 115_000, skip: !['darwin', 'win32'].includes(process.platform),
}, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-slots-'));
  let app;
  try {
    app = await launch(home);
    const settings = await app.firstWindow();
    await settings.evaluate(() => window.flow.settings.set('codex', { slots: 2 }));
    await app.close();
    app = await launch(home, { engine: true, sentry: true });
    const page = await app.firstWindow();
    page.setDefaultTimeout(30_000);
    await page.getByRole('button', { name: 'Принять', exact: true }).first().waitFor({ timeout: 60_000 });
    assert.equal((await page.evaluate(() => window.flow.engine.status())).slots, 2);
    const ids = await page.evaluate(async () => {
      const flow = window.flow;
      if (!(await flow.computerUse.status()).simulated) throw new Error('Replay expected');
      await flow.computerUse.install();
      const first = await flow.runs.start({ workflowId: 'sentry-fix' });
      const second = await flow.runs.start({ workflowId: 'sentry-fix' });
      return [first.runId, second.runId];
    });
    await until(page, async keys => {
      const pending = await window.flow.inbox.list({ status: 'pending' });
      return keys.every(id => pending.some(card => card.runId === id && card.content.kind === 'computer'));
    }, ids);
    const approve = id => page.evaluate(async runId => {
      const [item] = await window.flow.inbox.list({ runId, status: 'pending' });
      await window.flow.inbox.decide({ id: item.id, version: item.version, digest: item.digest, decision: 'approve' });
      return item.content.threadId;
    }, id);
    const ready = id => until(page, async key => {
      const view = await window.flow.screen.status(key);
      return view?.state === 'running' && view.frame ? { runId: key, threadId: view.threadId, revision: view.revision } : null;
    }, id);
    const first = await approve(ids[0]);
    const frame = await ready(ids[0]);
    assert.equal(frame.threadId, first);
    await page.evaluate(command => window.flow.screen.takeover(command), frame);
    const second = await approve(ids[1]);
    await until(page, async key =>
      (await window.flow.runs.get(key)).steps.some(step => step.kind === 'verify' && step.status === 'running'), ids[1]);
    assert.equal((await page.evaluate(id => window.flow.screen.status(id), ids[0])).state, 'paused');
    const occupied = await page.evaluate(() => window.flow.runs.overview());
    assert.equal(occupied.totals.running, 2);
    assert.deepEqual(occupied.screen, { runId: ids[0], manual: true });
    assert.equal(await page.evaluate(id => window.flow.screen.status(id), ids[1]), null);
    assert.equal((await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)), 2);
    const paused = await page.evaluate(id => window.flow.screen.status(id), ids[0]);
    await page.evaluate(command => window.flow.screen.release(command), revision(paused));
    const resumed = await ready(ids[0]);
    assert.equal(resumed.threadId, first);
    await page.evaluate(command => window.flow.screen.takeover(command), resumed);
    assert.equal(await page.evaluate(id => window.flow.screen.status(id), ids[1]), null);
    assert.equal((await page.evaluate(id => window.flow.screen.status(id), ids[0])).state, 'paused');
    await page.evaluate(async id => { await window.flow.runs.get(id); await window.flow.runs.cancel(id); }, ids[0]);
    await ready(ids[1]);
    assert.deepEqual((await page.evaluate(() => window.flow.runs.overview())).screen, { runId: ids[1], manual: false });
    assert.equal((await page.evaluate(id => window.flow.screen.status(id), ids[1])).threadId, second);
    await assert.rejects(page.evaluate(command => window.flow.screen.release(command), frame));
    await page.evaluate(async id => { await window.flow.runs.get(id); await window.flow.runs.cancel(id); }, ids[1]);
    await until(page, async key => (await window.flow.screen.status(key))?.state === 'stopped', ids[1]);
    assert.equal((await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)), 1);
    for (const id of ids) {
      assert.equal((await page.evaluate(run => window.flow.runs.get(run), id)).status, 'cancelled');
    }
  } finally {
    await app?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
