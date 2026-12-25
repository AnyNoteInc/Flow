import Database from 'better-sqlite3';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { until } from './support/workflow.mjs';

const shots = process.env.FLOW_E2E_SHOTS;

// S7-05: the panel beside the chat shows what the runs of a session changed, as git sees it.
test('the work panel lists the changes of a run the session started and shows each file as git diff does', { timeout: 150_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-changes-'));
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
    // What the agent of the run changed is still in its worktree, waiting for the decision; more files join it.
    const tree = join(home, 'workspace', 'worktrees', card.runId);
    await writeFile(join(tree, 'Заметки к исправлению.md'), 'Проверить повторный платёж\n');
    await writeFile(join(tree, 'receipt.bin'), Buffer.from([0, 1, 2, 3]));
    await writeFile(join(tree, 'payments.log'), 'платёж принят\n'.repeat(20_000));

    // A session of this person that started the run.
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
    await page.getByRole('region', { name: 'Сессии' }).getByRole('button', { name: 'Новая сессия' }).click();
    await page.getByRole('region', { name: 'Сессии' }).getByRole('button', { name: /^Исправление PAY-241/ }).click();
    await page.waitForFunction(async () => (await window.flow.chat.state('main')).messages.length === 2);

    await page.getByRole('button', { name: 'Рабочая панель' }).click();
    const panel = page.getByRole('complementary', { name: 'Рабочая панель' });
    assert.equal(await panel.getByRole('tab', { name: 'Изменения' }).getAttribute('aria-selected'), 'true');
    const files = panel.getByRole('region', { name: card.title ?? /./ }).getByRole('listitem');
    await panel.getByRole('button', { name: /^checkout\.json · Изменён/ }).waitFor();
    assert.deepEqual(await panel.locator('.changes li code').allInnerTexts(), ['checkout.json', 'payments.log', 'receipt.bin', 'Заметки к исправлению.md']);
    assert.equal(await files.count(), 4);
    if (shots) await page.screenshot({ path: join(shots, 'changes-list.png'), scale: 'css' });

    // The text of a file is the one git shows for it.
    await panel.getByRole('button', { name: /^checkout\.json/ }).click();
    const expected = execFileSync('git', ['diff', 'HEAD', '--', 'checkout.json'], { cwd: tree, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
    await panel.locator('.diff-text pre').waitFor();
    assert.equal(await panel.locator('.diff-text pre').evaluate(node => node.textContent), expected);
    if (shots) await page.screenshot({ path: join(shots, 'changes-diff.png'), scale: 'css' });
    await panel.getByRole('button', { name: 'К списку' }).click();
    // A binary or a large file is named, not read into the window.
    await panel.getByRole('button', { name: /^receipt\.bin/ }).click();
    await panel.getByText('Двоичный файл: его содержимое здесь не показывается.').waitFor();
    await panel.getByRole('button', { name: 'К списку' }).click();
    await panel.getByRole('button', { name: /^payments\.log/ }).click();
    await panel.getByText(/слишком большие для просмотра/).waitFor();
    await panel.getByRole('button', { name: 'К списку' }).click();

    // An open file belongs to its session: another one starts from its own list, and so does the way back.
    const sessions = page.getByRole('region', { name: 'Сессии' });
    await panel.getByRole('button', { name: /^checkout\.json/ }).click();
    await panel.locator('.diff-text pre').waitFor();
    await sessions.getByRole('button', { name: 'Новая сессия' }).click();
    await panel.getByText('Здесь появятся файлы, которые изменили прогоны этой сессии.').waitFor();
    assert.equal(await panel.locator('.file-diff').count(), 0);
    await sessions.getByRole('button', { name: /^Исправление PAY-241/ }).click();
    await panel.getByRole('button', { name: /^checkout\.json · Изменён/ }).waitFor();
    assert.equal(await panel.locator('.file-diff').count(), 0);

    // The panel is wider from the keyboard, and keeps that width after a restart of the window.
    const handle = panel.getByRole('separator', { name: 'Ширина панели' });
    await handle.focus();
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('Shift+ArrowLeft');
    assert.equal(await handle.getAttribute('aria-valuenow'), '480');
    assert.equal(Math.round((await panel.boundingBox()).width), 480);
    await panel.getByRole('tab', { name: 'Изменения' }).focus();
    await page.keyboard.press('ArrowRight');
    assert.equal(await panel.getByRole('tab', { name: 'Терминал' }).getAttribute('aria-selected'), 'true');
    await page.keyboard.press('End');
    assert.equal(await panel.getByRole('tab', { name: 'Контекст' }).getAttribute('aria-selected'), 'true');
    await page.reload();
    await page.getByRole('button', { name: 'Рабочая панель' }).click();
    assert.equal(await page.getByRole('separator', { name: 'Ширина панели' }).getAttribute('aria-valuenow'), '480');
    await page.keyboard.press('Escape');
    assert.equal(await panel.count(), 0);
  } finally {
    await app?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
