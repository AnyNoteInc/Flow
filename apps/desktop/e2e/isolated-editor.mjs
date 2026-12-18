import assert from 'node:assert/strict';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';

test('stock n8n edits one inactive copy and returns a reviewable diff to the original revision', { timeout: 210_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-editor-e2e-'));
  let desktop;
  try {
    desktop = await launch(home, { engine: true });
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(12_000);
    const button = name => page.getByRole('button', { name, exact: true });
    await page.getByRole('link', { name: 'Процессы', exact: true }).click();
    await page.locator('.engine-panel [data-state=ready]').waitFor({ timeout: 78_000 });
    await button('Создать сводку').click();
    const open = button('Открыть в n8n');
    await open.waitFor();
    const state = () => page.evaluate(async () => {
      const item = (await window.flow.workflows.list()).find(workflow => workflow.name === 'Утренняя сводка');
      return window.flow.workflows.get(item.id);
    });
    const original = await state();
    const launchCopy = async () => {
      const ready = desktop.waitForEvent('window', { timeout: 70_000 });
      await open.click();
      const editor = await ready;
      editor.setDefaultTimeout(15_000);
      await editor.getByText('Сводка Codex', { exact: true }).first().waitFor();
      assert.equal(new URL(editor.url()).origin, 'https://editor.flow.invalid');
      assert.equal(await editor.evaluate(() => !window.flow && !window.require && !window.process && !document.cookie), true);
      return editor;
    };
    const clean = async () => {
      const items = await readdir(join(home, 'state', 'n8n'));
      assert.equal(items.filter(item => item.startsWith('lab-editor-')).length, 0);
    };
    const moveStep = async editor => {
      const node = editor.locator('.vue-flow__node').filter({ hasText: 'Сводка Codex' });
      await node.waitFor();
      await editor.getByText('Saved', { exact: true }).first().waitFor();
      const box = await node.boundingBox();
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      await editor.mouse.move(x, y);
      await editor.mouse.down();
      await editor.mouse.move(x + 52, y - 96, { steps: 10 });
      await editor.mouse.up();
      const saved = editor.waitForResponse(response => response.request().method() === 'PATCH' &&
        new URL(response.url()).pathname.startsWith('/rest/workflows/'));
      await editor.getByText('Save', { exact: true }).first().click();
      assert.equal((await saved).status(), 200);
      await editor.getByText('Saved', { exact: true }).first().waitFor();
    };
    const first = await launchCopy();
    const blocked = await first.evaluate(async () => {
      const copy = '/rest/workflows/' + location.pathname.split('/')[2];
      const endpoints = [['/rest/workflows/run', 'POST'], [copy + '/activate', 'POST'], ['/rest/api-keys', 'GET'],
        ['/api/v1/workflows', 'POST'], ['/rest/workflows/other', 'GET'], ['/rest/credentials/unknown', 'GET'],
        ['/mcp-server/http', 'POST'], ['https://blocked.invalid/', 'GET'], ['http://127.0.0.1:1/', 'GET'], ['flow://ui/index.html', 'GET']];
      const checks = await Promise.all(endpoints.map(async ([url, method]) => {
        try { return (await fetch(url, { method })).status === 403; } catch { return true; }
      }));
      const live = await fetch(copy);
      const graph = (await live.json()).data;
      const bad = await fetch(copy, { method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...graph, active: true, expectedChecksum: graph.checksum }) });
      return checks.every(Boolean) && graph.active === false && !live.headers.get('set-cookie') &&
        !JSON.stringify(graph).includes('Сгруппируй') && bad.status === 400 &&
        (await (await fetch(copy)).json()).data.active === false && window.open('https://blocked.invalid/') === null;
    });
    assert.equal(blocked, true);
    await moveStep(first);
    await first.close();
    await page.getByText('Правки из n8n · Версия 1').waitFor();
    await clean();
    assert.equal(await page.locator('.workflow-external li').count(), 1);
    assert.deepEqual((await state()).draft, original.draft);
    await button('Отменить правки').click();
    assert.deepEqual((await state()).draft, original.draft);

    const next = await launchCopy();
    await moveStep(next);
    await next.close();
    await page.getByText('Правки из n8n · Версия 1').waitFor();
    await button('Сохранить').click();
    await page.getByText(/billing-api · Версия 2/).waitFor();
    const edited = await state();
    assert.notDeepEqual(edited.draft.graph.nodes[1].position, original.draft.graph.nodes[1].position);
    assert.deepEqual(edited.draft.graph.nodes[1].parameters, original.draft.graph.nodes[1].parameters);
    assert.equal(edited.applied, null);
    await clean();

    const stale = await launchCopy();
    await moveStep(stale);
    await page.evaluate(async ({ graph, digest, revision }) => {
      graph.name = 'Параллельная правка';
      await window.flow.workflows.saveDraft({ graph, expected: { revision, digest } });
    }, edited.draft);
    await stale.close();
    await page.getByText(/Правки из n8n не применены/).waitFor();
    const current = await page.evaluate(id => window.flow.workflows.get(id), original.id);
    assert.equal(current.draft.graph.name, 'Параллельная правка');
    assert.equal(current.draft.revision, 3);
    assert.equal(current.applied, null);
    await clean();

    await launchCopy();
    await desktop.evaluate(({ BrowserWindow }) => {
      const target = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().startsWith('https://editor.flow.invalid/'));
      target.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
    });
    await page.getByText(/Изолированный редактор недоступен/).waitFor();
    await clean();
    assert.deepEqual(await page.evaluate(id => window.flow.workflows.get(id), original.id), current);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
});
