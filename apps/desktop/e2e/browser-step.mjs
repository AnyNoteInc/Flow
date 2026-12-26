import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { prepareSummary, until } from './support/workflow.mjs';
import { checkStorage } from './support/check-storage.mjs';
import { close, journal, journalGraph, leaked, listen } from './support/browser-site.mjs';

const password = 'Robot-Pa55-' + Math.random().toString(36).slice(2, 10);
const typed = 'Три ошибки billing-api: две из-за повторной оплаты, одна при подтверждении.';

async function publish(page, graph) {
  return page.evaluate(async graph => {
    const { workflows, inbox } = window.flow;
    const { revision, digest } = await workflows.saveDraft({ graph, expected: null });
    const target = { id: graph.id, version: { revision, digest } };
    const report = await workflows.test({ ...target, testId: crypto.randomUUID() });
    if (!report.ok) throw new Error('Synthetic rehearsal failed: ' + report.reason);
    const { id } = await workflows.requestPublication({ ...target, action: 'publish' });
    const card = (await inbox.publications()).find(item => item.id === id);
    const decided = await inbox.decidePublication({ id: card.id, version: card.version, digest: card.digest, decision: 'approve' });
    if (decided.status !== 'approved') throw new Error('Synthetic approval failed');
    return target;
  }, graph);
}

// S7-09: a process works on a training site of this computer in the built-in browser: it signs in as its step says,
// fills the form and sends it only after approval in the Inbox; a restart while it waits goes on in the same execution.
test('a browser step signs in, waits for the person across a restart and sends the form only after approval', { timeout: 420_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-browserstep-'));
  const site = journal();
  const port = await listen(site.server);
  const origin = 'http://127.0.0.1:' + port;
  let app, page;
  async function open() {
    app = await launch(home, { engine: true });
    page = await app.firstWindow();
    page.setDefaultTimeout(20_000);
    await page.locator('h1').waitFor();
    await until(page, async () => !!(await window.flow.chat.state('main')).route);
  }
  const start = target => page.evaluate(async ({ id, version }) => (await window.flow.runs.start({ workflowId: id, version })).runId, target);
  /** The run's card of this kind in the Inbox. */
  const card = (runId, kind, timeout = 90_000) => until(page, async ({ runId, kind }) => {
    const { generation } = await window.flow.chat.state('main');
    const found = (await window.flow.inbox.browser({ generation })).find(item => item.browserRequest.run?.id === runId &&
      item.browserRequest.request.kind === kind);
    if (!found) {
      const current = await window.flow.runs.get(runId);
      if (current.finishedAt) throw new Error('Run ended: ' + current.status + ' at ' + current.steps.at(-1)?.kind);
    }
    return found && { ...found, generation };
  }, { runId, kind }, timeout);
  const decide = (item, decision) => page.evaluate(({ item, decision }) => window.flow.inbox.decideBrowser({
    generation: item.generation, id: item.id, version: item.version, digest: item.digest, decision }), { item, decision });
  const finished = id => until(page, async id => { const value = await window.flow.runs.get(id); return value.finishedAt && value; }, id, 90_000);
  /** n8n parks the execution a moment after the step's card appears; the run is waiting only then. */
  const parked = id => until(page, async id => { const value = await window.flow.runs.get(id);
    if (value.finishedAt) throw new Error('Run ended: ' + value.status); return value.status === 'waiting' && value; }, id, 30_000);
  const restart = async () => { await app.close(); app = undefined; await open(); };
  const graph = (id, signin) => journalGraph(origin, id, signin);
  try {
    await open();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(item => item.webContents.getURL().startsWith('flow://')).setContentSize(1440, 900));
    // The person allowed the training site and saved a service account for it.
    await page.evaluate(site => window.flow.browser.setSite({ site, policy: 'allow' }), origin);
    await page.evaluate(({ site, password }) => window.flow.browser.setAccount({ site, account: { username: 'robot', password } }), { site: origin, password });

    // A service account: the core signs in on the page; the run waits for the form's approval and survives a restart there.
    const account = await prepareSummary(page, graph('journal-account', 'account'));
    const first = await start(account);
    const before = await card(first, 'submit');
    assert.equal(before.browserRequest.run.name, 'Утренняя сводка');
    assert.deepEqual(site.posts.map(post => post.path), ['/signin']);
    assert.deepEqual(site.posts[0].fields, { user: 'robot', password });
    assert.equal(before.browserRequest.request.form.fields.find(field => field.name === 'summary')?.value, typed);
    await parked(first);
    // The person sees the process's page in the Overview, next to the chat.
    await page.getByRole('link', { name: 'Обзор', exact: true }).click();
    const panel = page.getByRole('complementary', { name: 'Рабочая панель' });
    if (!await panel.isVisible()) await page.getByRole('button', { name: 'Рабочая панель' }).click();
    await panel.getByRole('tab', { name: 'Браузер' }).click();
    await panel.getByTitle('Вкладка процесса «Утренняя сводка»').waitFor();
    await panel.getByText('Вкладка процесса «Утренняя сводка»', { exact: false }).waitFor();
    assert.equal(await leaked(home, password), undefined, 'Service account password on disk');
    await checkStorage(home);

    await restart();
    await parked(first);
    const after = await card(first, 'submit');
    assert.notEqual(after.id, before.id);
    const { generation } = await page.evaluate(() => window.flow.chat.state('main'));
    assert.equal((await page.evaluate(generation => window.flow.inbox.browser({ generation }), generation)).some(item => item.id === before.id), false);
    // The profile kept the sign-in: the core did not sign in again, nothing was sent before the approval.
    assert.deepEqual(site.posts.map(post => post.path), ['/signin']);
    await decide(after, 'approve');
    const done = await finished(first);
    assert.equal(done.status, 'completed', 'Failure at ' + done.steps.at(-1)?.kind);
    assert.deepEqual(done.steps.map(item => item.kind), ['dispatch', 'collect', 'agent', 'browser', 'compose']);
    assert.match(done.steps[3].summary, /Сводка записана/);
    assert.deepEqual(site.posts.slice(1), [{ path: '/journal', fields: { summary: typed } }]);

    // Rejecting the form cancels the run and sends nothing.
    const saved = await publish(page, graph('journal-saved', 'saved'));
    const second = await start(saved);
    await decide(await card(second, 'submit'), 'reject');
    assert.equal((await finished(second)).status, 'cancelled');
    assert.equal(site.posts.length, 2);

    // The person signs in each time: the run waits for them, across a restart too, and goes on when they say so.
    const person = await publish(page, graph('journal-person', 'person'));
    const third = await start(person);
    const ask = await card(third, 'signin');
    assert.equal(ask.browserRequest.site, origin);
    await parked(third);
    await restart();
    await parked(third);
    const again = await card(third, 'signin');
    assert.notEqual(again.id, ask.id);
    await page.getByRole('link', { name: 'Обзор', exact: true }).click();
    const view = page.getByRole('complementary', { name: 'Рабочая панель' });
    if (!await view.isVisible()) await page.getByRole('button', { name: 'Рабочая панель' }).click();
    await view.getByRole('tab', { name: 'Браузер' }).click();
    await view.getByText('ждёт, пока вы войдёте', { exact: false }).waitFor();
    await view.getByRole('button', { name: 'Готово, продолжить' }).click();
    const form = await card(third, 'submit');
    await page.getByRole('link', { name: 'Входящие', exact: true }).click();
    const article = page.getByRole('article', { name: 'Отправка формы' });
    await article.getByText('Процесс «Утренняя сводка»').waitFor();
    await article.getByRole('button', { name: 'Отправить форму' }).click();
    await page.getByRole('status').filter({ hasText: 'Прогон продолжится' }).waitFor();
    assert.equal((await finished(third)).status, 'completed');
    assert.ok(form.id);
    assert.equal(site.posts.filter(post => post.path === '/journal').length, 2);
    // Every record went with the session of a sign-in: the journal refuses others.
    assert.deepEqual(site.refused, []);
    assert.equal(await leaked(home, password), undefined, 'Service account password on disk');
    await checkStorage(home);
  } finally {
    await app?.close();
    await close(site.server);
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
});
