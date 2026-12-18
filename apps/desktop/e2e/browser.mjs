import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';

test('requests scoped replay permission, protects the profile and reveals only recorded evidence', {
  timeout: 120_000, skip: process.env.FLOW_QA_ENGINE !== '1' || !['darwin', 'win32'].includes(process.platform),
}, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-browser-'));
  let app;
  try {
    app = await launch(home, { engine: true, sentry: true });
    const page = await app.firstWindow();
    page.setDefaultTimeout(20_000);
    const first = page.getByRole('article').first();
    const pending = () => page.evaluate(() => window.flow.inbox.list({ status: 'pending' }));
    await first.getByRole('button', { name: 'Принять' }).waitFor({ timeout: 60_000 });
    assert.equal((await pending())[0].content.verification.mode, 'skipped');
    await first.getByRole('button', { name: 'Отклонить' }).click();
    await first.waitFor({ state: 'detached' });

    const screen = page.getByRole('button', { name: 'Запустить с показом экрана' });
    const allow = first.getByRole('button', { name: 'Разрешить' });
    await screen.click();
    await allow.waitFor();
    const [permission] = await pending();
    assert.equal(permission.content.kind, 'computer');
    const invalid = { id: permission.id, version: permission.version, digest: permission.digest, decision: 'edit', patch: 'ok' };
    await assert.rejects(page.evaluate(command => window.flow.inbox.decide(command), invalid));
    await first.getByRole('button', { name: 'Отклонить' }).click();
    await first.getByText(/Вы отклонили доступ/).waitFor();
    assert.deepEqual(await readdir(join(home, 'state/browser')), []);
    assert.deepEqual(await readdir(join(home, 'state/runs')), []);
    await first.getByRole('button', { name: 'Отклонить' }).click();
    await first.waitFor({ state: 'detached' });

    await screen.click();
    await allow.waitFor();
    assert.equal((await pending())[0].content.kind, 'computer');
    await allow.click();
    const before = first.getByRole('button', { name: 'Перед оплатой' });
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
    await first.getByRole('button', { name: 'Отклонить' }).click();
    await first.waitFor({ state: 'detached' });
    assert.equal((await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)), 1);
  } finally {
    await app?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
