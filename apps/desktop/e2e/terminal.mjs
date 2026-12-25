import Database from 'better-sqlite3';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { until } from './support/workflow.mjs';

const shots = process.env.FLOW_E2E_SHOTS;
// Durations of this run only, so that no other process is taken for ours.
const [first, second] = [5000 + Math.floor(Math.random() * 4000), 9000 + Math.floor(Math.random() * 4000)];
const running = pattern => { try { return execFileSync('pgrep', ['-f', pattern]).toString().trim() !== ''; } catch { return false; } };
async function files(folder) {
  const found = [];
  for (const entry of await readdir(folder, { withFileTypes: true, recursive: true }).catch(() => []))
    if (entry.isFile()) found.push(join(entry.parentPath, entry.name));
  return found;
}

// S7-06: the person's terminal in the working copy of a run the session started. Codex in tests is a stand-in, and so is its PTY.
test('the terminal opens only in a working copy of the session, keeps Flow out of its environment and ends with the app', { timeout: 150_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-terminal-'));
  let app;
  try {
    app = await launch(home, { engine: true, sentry: true });
    const page = await app.firstWindow();
    page.setDefaultTimeout(8000);
    await page.setViewportSize({ width: 1440, height: 900 });
    const card = await until(page, async () => {
      if ((await window.flow.runs.list()).some(run => run.status === 'failed')) throw new Error('PAY-241 failed');
      return (await window.flow.inbox.list({ status: 'pending' }))[0];
    }, null, 90_000);
    const tree = join(home, 'workspace', 'worktrees', card.runId);

    await page.getByRole('link', { name: 'Обзор', exact: true }).click();
    await page.getByRole('button', { name: 'Проверка связи', exact: true }).click();
    await page.getByRole('button', { name: 'Отправить сообщение' }).click();
    await page.waitForFunction(async () => (await window.flow.chat.state('main')).messages.length === 2);
    const db = new Database(join(home, 'state', 'runtime.db'), { fileMustExist: true });
    try {
      const { owner } = db.prepare("SELECT owner FROM threads WHERE source='chat' LIMIT 1").get();
      const id = randomUUID(), now = Date.now();
      db.prepare(`INSERT INTO threads(id,owner,mode,source,route,created_at,updated_at,title) VALUES(?,?,'replay','chat','{"kind":"personal"}',?,?,?)`)
        .run(id, owner, now, now, 'Исправление PAY-241');
      const link = { kind: 'run', id: 'night-errors', version: { revision: 1, digest: 'd'.repeat(64) }, runId: card.runId };
      for (const message of [{ role: 'user', text: 'Исправь двойное списание' }, { role: 'assistant', text: 'Запустил исправление.', links: [link] }])
        db.prepare('INSERT INTO messages(id,thread_id,role,content,ts) VALUES(?,?,?,?,?)').run(randomUUID(), id, message.role, JSON.stringify(message), now);
    } finally { db.close(); }
    const sessions = page.getByRole('region', { name: 'Сессии' });
    await sessions.getByRole('button', { name: 'Новая сессия' }).click();
    await sessions.getByRole('button', { name: /^Исправление PAY-241/ }).click();
    await page.waitForFunction(async () => (await window.flow.chat.state('main')).messages.length === 2);

    await page.getByRole('button', { name: 'Рабочая панель' }).click();
    const panel = page.getByRole('complementary', { name: 'Рабочая панель' });
    await panel.getByRole('tab', { name: 'Терминал' }).click();
    await panel.getByRole('button', { name: /^Новый терминал в «/ }).click();
    const shows = text => page.waitForFunction(value => document.querySelector('.terminal-screen pre')?.textContent?.includes(value), text);
    await shows('$ ');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Ввод в терминал');

    // The shell starts in the working copy, and nothing of Flow reaches it.
    await page.keyboard.type('pwd');
    await page.keyboard.press('Enter');
    await shows(tree);
    await page.keyboard.type('echo "[$FLOW_HOME][$CODEX_HOME][$FLOW_GATEWAY_TOKEN][$ELECTRON_RUN_AS_NODE]" mark-$((6*7))');
    await page.keyboard.press('Enter');
    await shows('[][][][] mark-42');
    await page.keyboard.type('printf "\\033[31mкрасный\\033[0m\\n"');
    await page.keyboard.press('Enter');
    await page.locator('.terminal-screen .fc1', { hasText: 'красный' }).waitFor();
    if (shots) await page.screenshot({ path: join(shots, 'terminal.png'), scale: 'css' });

    // Only a working copy of the open session: no other folder, and no terminal of another session.
    const chat = await page.evaluate(() => window.flow.chat.state('main'));
    const refused = await page.evaluate(async ({ threadId, generation, copy }) => {
      try { await window.flow.terminal.open({ threadId, generation, copy, size: { cols: 80, rows: 24 } }); return 'opened'; } catch { return 'refused'; }
    }, { ...chat, copy: randomUUID() });
    assert.equal(refused, 'refused');
    const [opened] = await page.evaluate(identity => window.flow.terminal.list(identity), { threadId: chat.threadId, generation: chat.generation });
    assert.equal(opened.copy, card.runId);

    // A command of the shell lives as long as its session: another session ends the terminal.
    await panel.locator('.terminal-input').focus();
    await page.keyboard.type('sleep ' + first + ' & echo started');
    await page.keyboard.press('Enter');
    await shows('started');
    assert.ok(running('sleep ' + first));
    await sessions.getByRole('button', { name: 'Новая сессия' }).click();
    for (let i = 0; i < 50 && running('sleep ' + first); i++) await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(running('sleep ' + first), false);
    await sessions.getByRole('button', { name: /^Исправление PAY-241/ }).click();
    await page.waitForFunction(async () => (await window.flow.chat.state('main')).messages.length === 2);
    await page.getByText('Откройте терминал кнопкой справа.', { exact: false }).waitFor();

    // A closed app leaves no shell behind.
    await panel.getByRole('button', { name: /^Новый терминал в «/ }).click();
    await shows('$ ');
    await page.keyboard.type('sleep ' + second + ' & echo again');
    await page.keyboard.press('Enter');
    await shows('again');
    assert.ok(running('sleep ' + second));
    await app.close();
    app = undefined;
    for (let i = 0; i < 50 && running('sleep ' + second); i++) await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(running('sleep ' + second), false);

    // What the terminal printed was kept in memory only: not in logs, databases or the Codex profile.
    for (const file of await files(home)) {
      if (file.startsWith(join(home, 'workspace'))) continue;
      const text = await readFile(file).catch(() => Buffer.alloc(0));
      assert.equal(text.includes('mark-42'), false, file);
    }
  } finally {
    await app?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
