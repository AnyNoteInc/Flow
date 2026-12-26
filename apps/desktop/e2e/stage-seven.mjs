import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { prepareSummary, until } from './support/workflow.mjs';
import { checkStorage } from './support/check-storage.mjs';
import { close, inPage, journal, journalGraph, leaked, listen } from './support/browser-site.mjs';
import { fixCard, runSession } from './support/session-run.mjs';

const shots = process.env.FLOW_E2E_SHOTS;
const password = 'Person-Pa55-' + Math.random().toString(36).slice(2, 10);
const typed = 'Три ошибки billing-api: две из-за повторной оплаты, одна при подтверждении.';
// What the terminal prints, never what is typed: it must stay in memory.
const printed = 'seven-' + (6 * 7);

// S7-13: the control scenario of stage 7 (docs/tasks/stage-7-workspace.md). The person signs in on a training site of this
// computer in the built-in browser themselves; a process works there under that saved sign-in, fills the form and sends it
// only after the approval in the Inbox. Meanwhile the person sees the process's page in the Overview, beside the chat, a
// terminal and the changes of a run. Codex plays recordings; the site, n8n, the browser profile and git are real.
test('stage 7: a process fills a form under the person\'s saved sign-in and sends it only after approval, seen in the Overview beside the chat, a terminal and the changes',
  { timeout: 480_000 }, async () => {
    const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-stageseven-'));
    const site = journal();
    const port = await listen(site.server);
    const origin = 'http://127.0.0.1:' + port;
    let app, page;
    async function open(sentry = false) {
      app = await launch(home, { engine: true, sentry });
      page = await app.firstWindow();
      page.setDefaultTimeout(20_000);
      await page.locator('h1').waitFor();
      // The page is drawn by the window itself, so the window gets the size, not an emulated viewport.
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(item => item.webContents.getURL().startsWith('flow://')).setContentSize(1440, 900));
      await until(page, async () => !!(await window.flow.chat.state('main')).route);
    }
    const restart = async sentry => { await app.close(); app = undefined; await open(sentry); };
    const panelTab = async name => {
      await page.getByRole('link', { name: 'Обзор', exact: true }).click();
      const panel = page.getByRole('complementary', { name: 'Рабочая панель' });
      if (!await panel.isVisible()) await page.getByRole('button', { name: 'Рабочая панель' }).click();
      await panel.getByRole('tab', { name }).click();
      return panel;
    };
    const settings = async () => {
      await page.getByRole('link', { name: 'Настройки', exact: true }).click();
      await page.getByRole('button', { name: 'Computer use', exact: true }).click();
    };
    /** The run's submit card in the Inbox. */
    const submitCard = runId => until(page, async runId => {
      const { generation } = await window.flow.chat.state('main');
      const found = (await window.flow.inbox.browser({ generation })).find(item => item.browserRequest.run?.id === runId &&
        item.browserRequest.request.kind === 'submit');
      if (!found) {
        const current = await window.flow.runs.get(runId);
        if (current.finishedAt) throw new Error('Run ended: ' + current.status + ' at ' + current.steps.at(-1)?.kind);
      }
      return found && { ...found, generation };
    }, runId, 90_000);
    /** n8n parks the execution a moment after the step's card appears; the run is waiting only then. */
    const parked = id => until(page, async id => { const value = await window.flow.runs.get(id);
      if (value.finishedAt) throw new Error('Run ended: ' + value.status); return value.status === 'waiting' && value; }, id, 30_000);
    const finished = id => until(page, async id => { const value = await window.flow.runs.get(id); return value.finishedAt && value; }, id, 90_000);
    try {
      await open();

      // 1. The person allows the journal for the agent and signs in there themselves: a saved sign-in, no service account.
      await settings();
      const sites = page.getByRole('region', { name: 'Сайты агента' });
      await sites.getByRole('textbox', { name: 'Сайт для агента' }).fill(origin);
      await sites.getByRole('button', { name: 'Разрешить сайт' }).click();
      await sites.getByRole('listitem').filter({ hasText: origin }).getByText('разрешён', { exact: true }).waitFor();
      assert.deepEqual(await page.evaluate(() => window.flow.browser.accounts()), []);
      let panel = await panelTab('Браузер');
      const address = panel.getByRole('textbox', { name: 'Адрес' });
      await address.fill(origin + '/journal');
      await address.press('Enter');
      const tabs = () => panel.getByRole('list', { name: 'Вкладки браузера' }).getByRole('listitem');
      await tabs().filter({ hasText: 'Вход' }).waitFor();
      await inPage(app, origin, `document.querySelector('[name=user]').value = 'Анна'; document.querySelector('[name=password]').value = ${JSON.stringify(password)}; document.forms[0].submit()`);
      await tabs().filter({ hasText: 'Журнал' }).waitFor();
      assert.deepEqual(site.posts, [{ path: '/signin', fields: { user: 'Анна', password } }]);
      await settings();
      await page.getByRole('region', { name: 'Сохранённые входы' }).getByText('127.0.0.1').waitFor();

      // 2. A restart: the sign-in stays in the browser's profile.
      await restart();
      await settings();
      await page.getByRole('region', { name: 'Сохранённые входы' }).getByText('127.0.0.1').waitFor();

      // 3. A published process with a browser step under the saved sign-in fills the form and waits for the person.
      const workflow = await prepareSummary(page, journalGraph(origin, 'journal-saved', 'saved'));
      const runId = await page.evaluate(async ({ id, version }) => (await window.flow.runs.start({ workflowId: id, version })).runId, workflow);
      const before = await submitCard(runId);
      assert.equal(before.browserRequest.run.name, 'Утренняя сводка');
      assert.equal(before.browserRequest.request.form.fields.find(field => field.name === 'summary')?.value, typed);
      await parked(runId);
      // Nothing was sent: the only post is the person's own sign-in; the process did not sign in.
      assert.deepEqual(site.posts.map(post => post.path), ['/signin']);

      // 4. A restart while it waits: the same execution waits on a new card, the old one is gone. The recorded night errors
      // start with this launch only: the test profile's fix does not outlive a restart, and its working copy is the one the
      // Overview shows.
      await restart(true);
      // The person watches the work panel as the step goes on: a snapshot exists only of the tab the person sees.
      panel = await panelTab('Браузер');
      await panel.getByTitle('Вкладка процесса «Утренняя сводка»').waitFor({ timeout: 90_000 });
      await parked(runId);
      const after = await submitCard(runId);
      assert.notEqual(after.id, before.id);
      assert.equal(typeof after.browserRequest.request.screenshot, 'string', 'The card has a snapshot of the page');
      const { generation } = await page.evaluate(() => window.flow.chat.state('main'));
      assert.equal((await page.evaluate(generation => window.flow.inbox.browser({ generation }), generation)).some(item => item.id === before.id), false);
      assert.deepEqual(site.posts.map(post => post.path), ['/signin']);

      // 5. The Overview: the session that started the fix, with its changes, a terminal and the process's page beside the chat.
      const fix = await fixCard(page);
      const tree = join(home, 'workspace', 'worktrees', fix.runId);
      await parked(fix.runId);
      await runSession(page, home, fix.runId);
      panel = await panelTab('Изменения');
      await panel.getByRole('button', { name: /^checkout\.json · Изменён/ }).click();
      const diff = execFileSync('git', ['diff', 'HEAD', '--', 'checkout.json'], { cwd: tree, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
      await panel.locator('.diff-text pre').waitFor();
      assert.equal(await panel.locator('.diff-text pre').evaluate(node => node.textContent), diff);

      await panel.getByRole('tab', { name: 'Терминал' }).click();
      await panel.getByRole('button', { name: /^Новый терминал в «/ }).click();
      const shows = text => page.waitForFunction(value => document.querySelector('.terminal-screen pre')?.textContent?.includes(value), text);
      await shows('$ ');
      await page.keyboard.type('echo seven-$((6*7))');
      await page.keyboard.press('Enter');
      await shows(printed);

      await panel.getByRole('tab', { name: 'Браузер' }).click();
      await panel.getByTitle('Вкладка процесса «Утренняя сводка»').waitFor();
      await panel.getByText('Вкладка процесса «Утренняя сводка»', { exact: false }).waitFor();
      const state = await page.evaluate(() => window.flow.browser.state());
      const active = state.tabs.find(tab => tab.id === state.active);
      assert.equal(active.run?.id, runId);
      assert.equal(active.url, origin + '/journal');
      // The run's page is a view of the window, placed where the panel leaves room for it and showing the journal.
      const host = panel.getByRole('region', { name: /^Страница/ });
      await page.waitForTimeout(400);
      const box = await host.boundingBox();
      const views = await app.evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows().find(item => item.webContents.getURL().startsWith('flow://'));
        return window.contentView.children.map(view => ({ bounds: view.getBounds(), url: view.webContents?.getURL(), title: view.webContents?.getTitle() }));
      });
      assert.equal(views.length, 1, 'One page on the window');
      const [view] = views;
      assert.equal(view.url, origin + '/journal');
      assert.equal(view.title, 'Журнал');
      assert.deepEqual(view.bounds, { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) });
      assert.ok(view.bounds.width > 200 && view.bounds.height > 200, 'The page has room: ' + JSON.stringify(view.bounds));
      const side = await panel.boundingBox();
      assert.ok(view.bounds.x >= Math.floor(side.x) && view.bounds.x + view.bounds.width <= Math.ceil(side.x + side.width) &&
        view.bounds.y >= Math.floor(side.y) && view.bounds.y + view.bounds.height <= Math.ceil(side.y + side.height), 'The page is inside the panel');
      // The chat stays in view on the left, not under the page.
      const answer = page.getByRole('article').filter({ hasText: 'Запустил исправление.' });
      assert.equal(await answer.isVisible(), true);
      const said = await answer.boundingBox();
      assert.ok(said.width > 100 && said.x + said.width <= view.bounds.x, 'The chat is beside the page');
      assert.equal(await page.getByRole('textbox', { name: 'Сообщение', exact: true }).isVisible(), true);
      if (shots) await page.screenshot({ path: join(shots, 'stage-seven-overview.png') });

      // 6. The approval in the Inbox: the card names the process and shows the text and the page; the form goes once.
      await page.getByRole('link', { name: /^Входящие/ }).first().click();
      const article = page.getByRole('article', { name: 'Отправка формы' });
      await article.getByText('Процесс «Утренняя сводка»').waitFor();
      await article.getByText(typed, { exact: false }).waitFor();
      await article.getByText('POST ' + origin + '/journal', { exact: false }).waitFor();
      const picture = article.getByRole('button', { name: 'Снимок страницы' }).locator('img');
      await picture.waitFor();
      assert.ok(await picture.evaluate(image => image.complete && image.naturalWidth > 0), 'The snapshot of the page is shown');
      assert.deepEqual(site.posts.map(post => post.path), ['/signin']);
      if (shots) await page.screenshot({ path: join(shots, 'stage-seven-inbox.png') });
      await article.getByRole('button', { name: 'Отправить форму' }).click();
      await page.getByRole('status').filter({ hasText: 'Прогон продолжится' }).waitFor();
      const done = await finished(runId);
      assert.equal(done.status, 'completed', 'Failure at ' + done.steps.at(-1)?.kind);
      assert.deepEqual(done.steps.map(item => item.kind), ['dispatch', 'collect', 'agent', 'browser', 'compose']);
      assert.match(done.steps[3].summary, /Сводка записана/);
      // The journal takes a record only with the session of the person's sign-in: the approved form carried it.
      assert.deepEqual(site.posts.slice(1), [{ path: '/journal', fields: { summary: typed } }]);
      assert.deepEqual(site.refused, []);

      // 7. Nothing of it on disk: neither the person's password nor what the terminal printed, nor a resume address.
      assert.equal(await leaked(home, password), undefined, 'The person\'s password on disk');
      await checkStorage(home);
      await app.close();
      app = undefined;
      assert.equal(site.posts.length, 2);
      assert.equal(await leaked(home, printed), undefined, 'Terminal output on disk');
      assert.equal(await leaked(home, password), undefined, 'The person\'s password on disk');
    } finally {
      await app?.close();
      await close(site.server);
      await rm(home, { recursive: true, force: true, maxRetries: 4 });
    }
  });
