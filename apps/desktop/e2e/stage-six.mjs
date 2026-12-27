import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import Database from 'better-sqlite3';
import { companyPackage } from './support/company-package.mjs';
import { launchCompany } from './support/launch.mjs';
import { publishDraft, until } from './support/workflow.mjs';

// S6-16: outside the replay mode the person closes the window and the app goes on in the menu bar and through sleep. Sleep is
// played by the events Electron gets from the system. Since S8-04 a schedule brings the work, not the errors of a company system.
test('stage 6: a schedule works with the window closed, stands still asleep and makes up once after waking up',
  { timeout: 480_000, skip: process.platform !== 'darwin' && 'The pilot platform is macOS' }, async () => {
    const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-rehearsal-'));
    const stored = sql => {
      const runtime = new Database(join(home, 'state/runtime.db'), { readonly: true, fileMustExist: true });
      try { return runtime.prepare(sql).pluck().all(); } finally { runtime.close(); }
    };
    const runs = () => stored("SELECT id FROM runs WHERE workflow_id='plan'").length;
    const completed = () => stored("SELECT id FROM runs WHERE workflow_id='plan' AND status='completed'").length;
    const reach = async (probe, expected, seconds, message) => {
      for (let i = 0; i < seconds * 4 && probe() < expected; i++) await delay(250);
      assert.ok(probe() >= expected, message);
    };
    /** Sleep and waking up must not fall on the minute the schedule fires. */
    const insideMinute = async () => { const second = new Date().getSeconds(); if (second < 5 || second > 35) await delay((65 - second) % 60 * 1000); };
    let desktop;
    try {
      desktop = await launchCompany(home, await companyPackage());
      const page = await desktop.firstWindow();
      page.setDefaultTimeout(30_000);
      await until(page, async () => (await window.flow.engine.status()).state === 'ready' && !!(await window.flow.chat.state('main')).route, undefined, 90_000);
      await page.evaluate(async () => {
        const nodes = [
          { id: 'plan', name: 'План', type: 'agent', position: [0, 0], parameters: { role: 'analyst', model: 'default', prompt: 'Составь план.' } },
          { id: 'result', name: 'Результат', type: 'draft', position: [250, 0], parameters: { channel: 'run' } }];
        await window.flow.workflows.saveDraft({ expected: null, graph: { schemaVersion: 1, id: 'plan', name: 'План', project: 'personal',
          trigger: { kind: 'schedule', cron: '* * * * *', timeZone: 'UTC', catchUp: true }, nodes,
          connections: { План: { main: [[{ node: 'Результат', type: 'main', index: 0 }]] } } } });
        await window.flow.settings.set('general', { tray: true });
      });
      await publishDraft(page, 'plan');
      await page.close();
      assert.equal(await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 0);
      await reach(completed, 1, 150, 'The schedule did not run while the window was closed');

      // Asleep: two times of the schedule pass and nothing starts.
      const power = event => desktop.evaluate(({ powerMonitor }, name) => { powerMonitor.emit(name); }, event);
      await insideMinute();
      await reach(completed, runs(), 30, 'A run did not end');
      await power('suspend');
      const before = runs();
      await delay(120_000);
      assert.equal(runs(), before);

      // Awake: the missed times are made up by one run, and more waking up starts nothing new.
      await insideMinute();
      assert.equal(runs(), before);
      await power('resume');
      await reach(completed, before + 1, 20, 'The missed run was not made up');
      for (let i = 0; i < 2; i++) { await power('suspend'); await power('resume'); await delay(500); }
      assert.equal(runs(), before + 1);

      // The person opens the window from the menu bar and finds the result.
      const opened = desktop.waitForEvent('window');
      await desktop.evaluate(({ app }) => { app.emit('activate'); });
      const again = await opened;
      again.setDefaultTimeout(30_000);
      await again.getByRole('link', { name: 'Процессы', exact: true }).click();
      await again.getByRole('link', { name: 'Открыть схему «План»' }).click();
      await again.getByRole('tab', { name: 'Прогоны' }).click();
      await again.getByRole('list', { name: 'Прогоны процесса' }).locator('[data-run=completed]').first().waitFor();
    } finally {
      await desktop?.close();
      await rm(home, { recursive: true, force: true, maxRetries: 4 });
    }
  });
