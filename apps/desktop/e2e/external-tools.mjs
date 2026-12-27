import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { answerDialogs, programFile } from './support/mcp-server.mjs';
import { testProfiles } from './support/stage-three.mjs';
import { until } from './support/workflow.mjs';

const find = 'Найди PAY-241 через docs';
const comment = 'Оставь учебный комментарий к PAY-241';
const config = programFile('docs') + 'enabled_tools=["search","add_comment"]\n' +
  '[mcp_servers.docs.flow]\nagents=["chat","analyst"]\n';

testProfiles('a reviewed MCP source is visible to new threads only and a call that asks is made once, after the decision', { timeout: 100_000 }, async launch => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-extchat-'));
  const file = join(home, 'mcp/docs.toml');
  let app, page;
  const open = async () => {
    app = await launch(home);
    page = await app.firstWindow();
    page.setDefaultTimeout(12_000);
    await until(page, async () => !!(await window.flow.chat.state('main')).route);
    await page.evaluate(() => { location.hash = '#/extensions/mcp'; });
  };
  const card = () => page.getByRole('article', { name: 'Сервер docs' });
  const accept = () => card().getByRole('button', { name: /^Включить/ });
  const revoke = () => card().getByRole('button', { name: 'Выключить', exact: true });
  const start = () => page.evaluate(async () => window.flow.chat.route({
    threadId: 'main', generation: (await window.flow.chat.state('main')).generation, route: { kind: 'design' },
  }));
  const send = text => page.evaluate(async text => window.flow.chat.send({
    threadId: 'main', generation: (await window.flow.chat.state('main')).generation, text, requestId: crypto.randomUUID(),
  }), text);
  const result = () => until(page, async () => {
    const state = await window.flow.chat.state('main');
    return !state.busy && state;
  });
  const audit = () => {
    const db = new Database(join(home, 'state/runtime.db'), { readonly: true });
    try {
      return db.prepare("SELECT action, target, fields FROM audit_log WHERE target LIKE 'ext_docs__%' OR action LIKE 'mcp.review.%' ORDER BY id").all();
    } finally { db.close(); }
  };
  async function blocked() {
    const before = audit();
    await send(find);
    assert.ok((await result()).error);
    assert.deepEqual(audit(), before);
  }
  try {
    await open();
    await writeFile(file, config);
    await answerDialogs(app, 1);
    await accept().waitFor();
    await start();
    await blocked();
    await accept().click();
    await revoke().waitFor();
    await blocked();
    await start();
    await page.getByRole('link', { name: 'Чат', exact: true }).click();
    await page.getByRole('textbox', { name: 'Сообщение' }).fill(find);
    await page.getByRole('button', { name: 'Отправить сообщение' }).click();
    await page.getByText(/Исправление на проверке/).waitFor();
    assert.equal((await result()).error, undefined);
    await send(comment);
    assert.match((await result()).messages.at(-1).text, /ждёт вашего решения/);
    await page.getByRole('link', { name: 'Входящие', exact: true }).click();
    const review = page.getByRole('article', { name: 'Разрешение инструмента' });
    await review.getByText(/Проверить повторное нажатие до выпуска/).waitFor();
    await review.getByRole('button', { name: 'Разрешить один раз' }).click();
    await page.getByRole('link', { name: 'История', exact: true }).click();
    await review.getByText('Выполнено', { exact: true }).waitFor();
    await review.getByRole('region', { name: 'Ответ сервера' }).getByText(/PAY-241/).waitFor();
    assert.equal(await review.getByRole('button').count(), 0);
    const rows = audit();
    assert.deepEqual(rows.map(item => item.action), ['mcp.allowed', 'mcp.completed', 'mcp.asked', 'mcp.completed', 'mcp.review.approved', 'mcp.review.done']);
    const [id] = JSON.parse(rows[0].fields);
    assert.ok(rows.every(item => JSON.parse(item.fields)[0] === id));
    // A limit on the whole server comes from an earlier version or an import; its page says so and lifts it.
    await page.evaluate(async () => {
      const { generation } = await window.flow.chat.state('main');
      const { epoch, entries: [{ path, revision, digest }] } = await window.flow.mcp.permissions({ generation });
      await window.flow.mcp.setPermission({ generation, epoch, path, revision, digest, change: { kind: 'domain', policy: 'deny' } });
      location.hash = '#/extensions/mcp';
    });
    const limited = card().getByText('Раньше вы запретили все инструменты этого сервера.'), lift = card().getByRole('button', { name: 'Снять' });
    await limited.waitFor();
    await blocked();
    await page.evaluate(() => window.flow.settings.export());
    await lift.click();
    await limited.waitFor({ state: 'detached' });
    await blocked();
    await start();
    await send(find);
    assert.match((await result()).messages.at(-1).text, /Исправление на проверке/);
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async (_window, data) => ({ response: data.detail.includes('Остальные изменения') ? 1 : 0 });
    });
    const imported = await page.evaluate(async () => {
      const { id, digest } = await window.flow.settings.import('flow.export.toml');
      const { generation } = await window.flow.chat.state('main');
      return window.flow.settings.applyImport({ id, digest, generation });
    });
    assert.ok(imported.confirmed && imported.imported.includes('permissions') && !imported.refreshRequired);
    await limited.waitFor();
    // No call while denied. Reopening the domain must not revive the previous thread.
    await lift.click();
    await limited.waitFor({ state: 'detached' });
    await blocked();
    await start();
    await send(find);
    assert.match((await result()).messages.at(-1).text, /Исправление на проверке/);
    await app.close();
    const log = await readFile(join(home, 'logs/codex', id + '.jsonl'), 'utf8');
    for (const { action } of rows) assert.ok(log.includes(action), action);
    assert.ok(!log.includes('Проверить повторное нажатие'));
    await open();
    await revoke().waitFor();
    await start();
    await send(find);
    assert.match((await result()).messages.at(-1).text, /Исправление на проверке/);
    await revoke().click();
    await accept().waitFor();
    await blocked();
    await accept().click();
    await revoke().waitFor();
    await start();
    await writeFile(file, config.replace('mcp-server.mjs"', 'mcp-server.mjs","--collection","catalog"'));
    await card().getByText('Изменился', { exact: true }).waitFor();
    await blocked();
    assert.equal(audit().filter(row => row.action === 'mcp.completed').length, 5);
  } finally {
    try { await app?.close(); } finally { await rm(home, { recursive: true, force: true }); }
  }
});
