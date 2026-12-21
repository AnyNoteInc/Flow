import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import Database from 'better-sqlite3';
import { launch } from './support/launch.mjs';

// The app's own child processes, n8n and Codex among them, by walking the process tree.
function descendants(root) {
  const table = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n')
    .map(line => line.trim().split(/\s+/).map(Number));
  const found = [];
  const queue = [root];
  while (queue.length) {
    const parent = queue.shift();
    for (const [pid, ppid] of table) if (ppid === parent) { found.push(pid); queue.push(pid); }
  }
  return found;
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
// macOS reports the activation policy change a moment after app.dock.hide() or show().
async function dockVisible(desktop, expected) {
  let visible;
  for (let i = 0; i < 40; i++) {
    visible = await desktop.evaluate(({ app }) => app.dock.isVisible());
    if (visible === expected) break;
    await delay(125);
  }
  return visible;
}

// S6-04: with «Работать из трея» on, a closed window leaves the processes running. A recorded
// Sentry issue reaches its card while no window is open, the window comes back, and quitting
// leaves neither n8n nor Codex behind.
test('a run reaches its card with the window closed, and quitting stops every child process', {
  timeout: 180_000, skip: process.platform !== 'darwin' && 'the menu bar app is checked on macOS',
}, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-menubar-'));
  let desktop;
  // The card counts once its run waits for it: the Inbox shows it only then.
  const pending = () => {
    const runtime = new Database(join(home, 'state/runtime.db'), { readonly: true, fileMustExist: true });
    try { return runtime.prepare(`SELECT count(*) FROM inbox_items i JOIN runs r ON r.id=i.run_id
      WHERE i.status='pending' AND r.status='waiting'`).pluck().get(); } finally { runtime.close(); }
  };
  try {
    desktop = await launch(home, { engine: true, sentry: true });
    const page = await desktop.firstWindow();
    await page.evaluate(() => window.flow.settings.set('general', { tray: true }));
    const status = await page.evaluate(() => window.flow.settings.system());
    assert.equal(status.tray, true);
    // The test profile never changes the login items.
    assert.equal(status.loginItem, 'unavailable');
    const before = pending();
    await page.close();
    assert.equal(await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 0);
    assert.equal(await dockVisible(desktop, false), false);

    let cards = before;
    for (let i = 0; i < 480 && cards <= before; i++) { await delay(250); cards = pending(); }
    assert.ok(cards > before, 'The run did not reach its card while the window was closed');

    const opened = desktop.waitForEvent('window');
    await desktop.evaluate(({ app }) => app.emit('activate'));
    const again = await opened;
    await again.getByRole('heading', { level: 1 }).first().waitFor();
    assert.equal(await dockVisible(desktop, true), true);
    const shown = await again.evaluate(() => window.flow.inbox.list({ status: 'pending' }));
    assert.ok(shown.length >= 1);

    const main = await desktop.evaluate(() => process.pid);
    const children = descendants(main);
    assert.ok(children.length >= 2, 'Expected n8n and Codex as child processes');
    await desktop.close();
    desktop = undefined;
    for (let i = 0; i < 40 && children.some(alive); i++) await delay(250);
    assert.deepEqual(children.filter(alive), [], 'Child processes outlived the app');
  } finally {
    await desktop?.close();
    await rm(home, { force: true, recursive: true, maxRetries: 4 });
  }
});
