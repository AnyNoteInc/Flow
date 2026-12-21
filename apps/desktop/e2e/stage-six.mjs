import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import Database from 'better-sqlite3';
import { companyPackage } from './support/company-package.mjs';
import { connectCompany, project, systems } from './support/company-profile.mjs';
import { companyServer } from './support/company-server.mjs';
import { launchCompany } from './support/launch.mjs';
import { until } from './support/workflow.mjs';

// S6-16: the pilot's control scenario (docs/tasks/stage-6-pilot.md) outside the replay mode. The person
// connects the company once and closes the window. The app goes on in the menu bar, through sleep, and
// what it prepared waits in the Inbox. Sleep is played by the events Electron gets from the system.
test('stage 6: errors before, during and after sleep are handled once with the window closed, and only approvals leave the computer',
  { timeout: 420_000, skip: process.platform !== 'darwin' && 'The pilot platform is macOS' }, async () => {
    const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-rehearsal-'));
    const [app, company] = await Promise.all([companyPackage(), companyServer(systems)]);
    const stored = sql => {
      const runtime = new Database(join(home, 'state/runtime.db'), { readonly: true, fileMustExist: true });
      try { return runtime.prepare(sql).pluck().all(); } finally { runtime.close(); }
    };
    const runs = () => stored('SELECT id FROM runs').length;
    // The Inbox shows a card once its run waits for it.
    const cards = () => stored("SELECT i.id FROM inbox_items i JOIN runs r ON r.id=i.run_id WHERE i.status='pending' AND r.status='waiting'").length;
    const settled = async (probe, expected, seconds, message) => {
      for (let i = 0; i < seconds * 4 && probe() < expected; i++) await delay(250);
      assert.equal(probe(), expected, message);
    };
    // Any request counts: within the same second as the last poll there is no window of time to ask issues for.
    const polls = () => company.seen.filter(item => item.system === 'sentry').length;
    let desktop;
    try {
      desktop = await launchCompany(home, app);
      const page = await desktop.firstWindow();
      page.setDefaultTimeout(30_000);
      await connectCompany(page, company, { jira: true });
      await page.evaluate(() => window.flow.settings.set('general', { tray: true }));
      await page.close();
      assert.equal(await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 0);

      // The window is closed: polling finds the error, and its run reaches the card.
      const first = company.fail('TypeError: Reduce of empty array with no initial value');
      await settled(cards, 1, 150, 'The run did not reach its card while the window was closed');

      // Asleep: nothing is asked and nothing starts.
      const power = event => desktop.evaluate(({ powerMonitor }, name) => { powerMonitor.emit(name); }, event);
      await power('suspend');
      const before = polls();
      const second = company.fail('RangeError: Invalid count value: -1');
      const third = company.fail('SyntaxError: Unexpected end of JSON input');
      await delay(5000);
      assert.deepEqual([polls(), runs()], [before, 1]);

      // Awake: both errors are picked up, each once. More waking up starts nothing new.
      await power('resume');
      await settled(cards, 3, 150, 'The errors from the time asleep did not reach their cards');
      for (let i = 0; i < 2; i++) {
        const seen = polls();
        await power('suspend');
        await power('resume');
        await settled(() => Math.min(polls(), seen + 1), seen + 1, 30, 'The app did not poll after waking up');
        await delay(1500);
      }
      await delay(1000);
      assert.deepEqual([runs(), cards()], [3, 3]);
      assert.deepEqual(company.writes(), []);

      // The person opens the window from the menu bar and decides.
      const opened = desktop.waitForEvent('window');
      await desktop.evaluate(({ app: electron }) => { electron.emit('activate'); });
      const inbox = await opened;
      inbox.setDefaultTimeout(30_000);
      await inbox.getByRole('link', { name: /^Входящие/ }).first().click();
      const card = title => inbox.getByRole('article', { name: new RegExp(title) });
      const waiting = await inbox.evaluate(() => window.flow.inbox.list({ status: 'pending' }));
      assert.deepEqual(waiting.map(item => item.content.issue).sort(), [first, second, third].map(issue => issue.shortId).sort());
      const runOf = issue => waiting.find(item => item.content.issue === issue.shortId).runId;
      const ended = (issue, status) => until(inbox, async ([id, expected]) => (await window.flow.runs.get(id)).status === expected, [runOf(issue), status], 60_000);

      // Rejected: the run ends and GitLab has not been written to.
      await card('Invalid count value').getByRole('button', { name: 'Отклонить' }).click();
      await ended(second, 'completed');
      assert.deepEqual(company.writes(), []);

      // Approved: one branch and one merge request, and still nothing in Jira.
      await card('Reduce of empty array').getByRole('button', { name: 'Принять' }).click();
      await ended(first, 'completed');
      assert.deepEqual(company.mergeRequests.map(item => item.source_branch), ['flow/fix-' + runOf(first)]);
      assert.deepEqual(company.comments, []);

      // The comment in Jira needs a decision of its own.
      // The approval opened the page of the run.
      await inbox.getByRole('link', { name: /^Входящие/ }).first().click();
      await inbox.getByRole('link', { name: 'Сообщения', exact: true }).click();
      await inbox.getByLabel('Ключ задачи Jira').fill('PAY-12');
      await inbox.getByRole('button', { name: 'Подготовить комментарий' }).click();
      const comment = inbox.getByRole('article', { name: 'Комментарий в Jira · PAY-12' });
      await comment.waitFor();
      assert.deepEqual(company.comments, []);
      await comment.getByRole('button', { name: 'Отправить' }).click();
      await until(inbox, async () => {
        const { generation } = await window.flow.chat.state('main');
        const list = await window.flow.inbox.comments({ generation });
        return (Array.isArray(list) ? list : list.items).some(item => item.status === 'approved');
      });
      assert.equal(company.comments.length, 1);
      assert.equal(company.comments[0].issue, 'PAY-12');
      assert.ok(company.comments[0].body.includes(company.origins.gitlab + project + '/-/merge_requests/18'));

      // The third card still waits, and nothing else was sent.
      assert.equal(cards(), 1);
      assert.equal(company.branchOf('flow/fix-' + runOf(third)), undefined);
      assert.deepEqual(company.writes().map(item => item.system), ['gitlab', 'gitlab', 'jira']);
    } finally {
      await desktop?.close();
      await company.close();
      await rm(home, { recursive: true, force: true, maxRetries: 4 });
    }
  });
