import Database from 'better-sqlite3';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { prepareSummary, until } from './support/workflow.mjs';
import { choose } from './support/select.mjs';

test('the settings matrix applies tool, project, source and watch restrictions and keeps them on restart', {
  timeout: 110_000,
}, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-controls-'));
  let app, page;
  const click = name => page.getByRole('button', { name, exact: true }).click();
  const select = (name, option) => choose(page.getByRole('combobox', { name, exact: true }), option);
  const toggle = name => page.getByRole('switch', { name, exact: true }).click();
  const controls = () => page.evaluate(() => window.flow.settings.access());
  // S8-05: the project and the sources have no switches on screen, the core still obeys them.
  const edit = change => page.evaluate(async change => {
    const { settings } = window.flow;
    return settings.editAccess({ ...change, epoch: (await settings.access()).epoch });
  }, change);
  const sample = () => page.evaluate(() => window.flow.connectors.sample({ source: 'jira', action: 'done' }));
  async function open() {
    app = await launch(home);
    page = await app.firstWindow();
    page.setDefaultTimeout(9_000);
    await page.getByRole('link', { name: 'Настройки', exact: true }).click();
    await page.evaluate(() => window.flow.auth.status());
  }
  try {
    await open();
    const { epoch, tools } = await controls();
    // 48 internal tools, among them five reads of Grafana, Elasticsearch and Jaeger (S6-12), eleven of the
    // built-in browser (S7-08), the request for a decision (S8-08) and five of the notes (S8-09), for five roles.
    assert.equal(tools.length, 240);
    assert.equal(tools.find(row => row.name === 'browser_read' && row.role === 'chat').effective, 'allow');
    assert.equal(tools.find(row => row.name === 'browser_submit' && row.role === 'developer').effective, 'deny');
    assert.equal(tools.find(row => row.name === 'trace_get' && row.role === 'assistant').effective, 'allow');
    assert.equal(tools.find(row => row.name === 'browser_read' && row.role === 'analyst').effective, 'allow');
    assert.equal(tools.find(row => row.name === 'memory_search' && row.role === 'chat').effective, 'allow');
    assert.equal(tools.find(row => row.name === 'memory_save' && row.role === 'chat').effective, 'ask');
    assert.equal(tools.find(row => row.name === 'memory_save' && row.role === 'reviewer').effective, 'deny');
    assert.equal(tools.find(row => row.name === 'memory_propose' && row.role === 'reviewer').effective, 'ask');
    assert.equal(tools.find(row => row.name === 'workflow_create' && row.role === 'developer').effective, 'deny');
    const forbidden = { epoch, kind: 'tool', name: 'workflow_publish', role: 'chat', policy: 'allow' };
    await assert.rejects(page.evaluate(raw => window.flow.settings.editAccess(raw), forbidden));
    await click('Права и безопасность');
    await page.locator('.access-rights summary').filter({ hasText: 'Наблюдения' }).click();
    await select('Создавать наблюдения', 'deny');
    await until(page, async () => (await window.flow.settings.access()).tools
      .some(row => row.role === 'chat' && row.name === 'watch_create' && row.effective === 'deny'));
    await assert.rejects(page.evaluate(epoch => window.flow.settings.editAccess({ epoch, kind: 'repo', enabled: false }), epoch));
    const exportPath = await page.evaluate(() => window.flow.settings.exportGroup('mcp'));
    const exported = await readFile(join(home, exportPath), 'utf8');
    assert.match(exported, /watch_create/);
    assert.doesNotMatch(exported, /workflow_publish|allow|password/);
    assert.equal((await edit({ kind: 'repo', enabled: false })).repo, false);
    await assert.rejects(page.evaluate(async () => {
      const { chat } = window.flow;
      const { threadId, generation } = await chat.state('main');
      await chat.route({ threadId, generation, route: { kind: 'question' } });
    }));
    await click('Computer use');
    await toggle('Окно тестового магазина');
    await until(page, async () => !(await window.flow.settings.access()).application);
    const jira = { source: 'jira', enabled: true, minutes: 3, useReference: true };
    const polled = async connection => (await edit({ kind: 'source', connection })).connections.find(row => row.source === 'jira');
    assert.deepEqual(await polled(jira).then(({ useReference, minutes }) => [useReference, minutes]), [true, 3]);
    assert.equal((await polled({ ...jira, enabled: false })).enabled, false);
    await assert.rejects(sample());
    await polled(jira);
    await until(page, async () => (await window.flow.settings.access()).connections.some(source => source.source === 'jira' && source.online));
    await click('Наблюдения');
    await select('Интервал наблюдений', '5');
    await select('Лимит наблюдений', '1');
    await select('Срок по умолчанию', '3');
    await select('Куда уведомлять', 'inbox');
    await toggle('Проверка смысла ответа');
    await until(page, async () => !(await window.flow.settings.get('watches')).watchLimits.semantic);
    const session = await page.evaluate(async () => ({ generation: (await window.flow.chat.state('main')).generation }));
    const input = { source: 'jira', project: 'billing', target: 'PAY-241', action: { kind: 'notify' }, onExpiry: 'notify',
      repeat: false, condition: { event: 'issue.status', value: 'Done' } };
    const create = input => page.evaluate(raw => window.flow.watches.create(raw), { ...session, input });
    await assert.rejects(create({ ...input, condition: { event: 'issue.comment', meaning: 'Ответили?' } }));
    const watch = await create(input);
    assert.equal(Date.parse(watch.expiresAt) - Date.parse(watch.createdAt), 3 * 86400_000);
    await assert.rejects(create(input));
    await click('Права и безопасность');
    await toggle('Jira');
    await until(page, async () => (await window.flow.settings.access()).connections.some(source => source.source === 'jira' && !source.permitted));
    await assert.rejects(sample());
    assert.equal((await page.evaluate(s => window.flow.watches.list(s), session))[0].error, 'denied');
    await toggle('Jira');
    await until(page, async () => (await window.flow.settings.access()).connections.some(source => source.source === 'jira' && source.online));
    await sample();
    assert.equal((await page.evaluate(s => window.flow.watches.hits(s), session))[0].watchId, watch.id);
    assert.equal(await page.locator('.app-notice').count(), 0);
    await app.close();
    app = undefined;
    await open();
    const current = await controls();
    assert.ok(!current.application && !current.repo);
    assert.equal(current.connections.find(source => source.source === 'jira').effectiveMinutes, 5);
    assert.equal(current.tools.find(row => row.role === 'chat' && row.name === 'watch_create').effective, 'deny');
    await page.evaluate(async () => {
      const { chat } = window.flow;
      const { threadId, generation } = await chat.state('main');
      const value = await chat.route({ threadId, generation, route: { kind: 'watch' } });
      return chat.send({ threadId: 'main', generation: value.generation, text: 'Следи за PAY-241 до Done', requestId: crypto.randomUUID() });
    });
    await until(page, async () => !(await window.flow.chat.state('main')).busy);
    assert.equal(await page.evaluate(async () => (await window.flow.watches.list({ generation: (await window.flow.chat.state('main')).generation })).length), 1);
    const history = new Database(join(home, 'state/runtime.db'), { readonly: true });
    try {
      assert.ok(history.prepare("SELECT 1 FROM audit_log WHERE action='mcp.denied' AND target='watch_create'").get());
      for (const event of ['access.repo', 'access.application', 'access.domain', 'access.source', 'mcp.policy']) {
        assert.ok(history.prepare("SELECT 1 FROM audit_log WHERE action=? AND actor='user'").get(event));
      }
    } finally { history.close(); }
  } finally {
    await app?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
});

test('reset closes the local engine, preserves files, logs and settings and never replays an old approval', {
  timeout: 150_000,
}, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-maintenance-'));
  let app, page;
  async function open() {
    app = await launch(home, { engine: true });
    page = await app.firstWindow();
    page.setDefaultTimeout(10_000);
    await page.locator('h1').waitFor();
  }
  try {
    await open();
    const target = await prepareSummary(page);
    const approval = (await page.evaluate(() => window.flow.inbox.publications()))[0];
    const path = join(home, 'workflows', target.id + '.json');
    const content = await readFile(path, 'utf8');
    const oldLogs = await readdir(join(home, 'logs/sessions'));
    await page.getByRole('link', { name: 'Настройки', exact: true }).click();
    await page.getByRole('button', { name: 'Данные и журналы' }).click();
    await choose(page.getByLabel('Рабочая папка прогонов'), 'workspace-alt');
    await choose(page.getByLabel('Хранение истории прогонов'), '7');
    await page.getByRole('button', { name: 'Создать копию' }).click();
    await page.getByText(/Копия проверена/).waitFor();
    const reset = page.getByRole('button', { name: 'Сбросить состояние', exact: true });
    await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 0 }); });
    await reset.click();
    await page.getByText('Сброс отменён').waitFor();
    assert.equal((await page.evaluate(() => window.flow.inbox.publications())).length, 1);
    await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }); });
    const closed = app.waitForEvent('close', { timeout: 35_000 });
    await reset.click();
    await closed;
    app = undefined;
    assert.ok(!(await readdir(join(home, 'state'))).includes('runtime.db'));
    assert.equal(await readFile(path, 'utf8'), content);
    assert.ok((await readdir(join(home, 'backups'))).some(name => name.startsWith('before-reset-')));
    await open();
    const retained = await readdir(join(home, 'logs/sessions'));
    assert.ok(oldLogs.length && oldLogs.every(name => retained.includes(name)));
    const settings = await page.evaluate(() => window.flow.settings.storage());
    assert.equal(settings.workspace, 'workspace-alt');
    assert.equal(settings.runRetentionDays, 7);
    await page.getByRole('link', { name: 'Процессы', exact: true }).click();
    await page.locator('.engine-panel [data-state=ready]').waitFor({ timeout: 75_000 });
    assert.deepEqual(await page.evaluate(() => window.flow.inbox.publications()), []);
    await assert.rejects(page.evaluate(card => window.flow.inbox.decidePublication({
      id: card.id, digest: card.digest, version: card.version, decision: 'approve',
    }), approval));
    await assert.rejects(page.evaluate(({ id, version }) => window.flow.runs.start({ workflowId: id, version }), target));
    assert.deepEqual(await page.evaluate(() => window.flow.runs.list()), []);
  } finally {
    await app?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
});

test('PAY-241 uses the selected workspace, skips a prohibited window and checks domains again before approval', {
  timeout: 125_000,
}, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-perimeters-'));
  let app;
  try {
    app = await launch(home);
    let page = await app.firstWindow();
    await page.locator('h1').waitFor();
    await page.evaluate(async () => {
      const { settings } = window.flow;
      await settings.set('data', { workspace: 'workspace-alt' });
      await settings.editAccess({ kind: 'application', enabled: false, epoch: (await settings.access()).epoch });
    });
    await app.close();
    app = undefined;
    app = await launch(home, { engine: true, sentry: true });
    page = await app.firstWindow();
    await page.locator('h1').waitFor();
    const card = await until(page, async () => {
      if ((await window.flow.runs.list()).some(run => run.status === 'failed')) throw new Error('PAY-241 failed');
      return (await window.flow.inbox.list({ status: 'pending' }))[0];
    }, null, 78_000);
    assert.equal(card.content.kind, 'change');
    assert.equal(card.content.verification.mode, 'skipped');
    assert.deepEqual(await readdir(join(home, 'workspace/worktrees')), []);
    assert.deepEqual(await readdir(join(home, 'workspace-alt/worktrees')), [card.runId]);
    const deny = source => page.evaluate(async source => {
      const { settings } = window.flow;
      return settings.editAccess({ kind: 'domain', source, enabled: false, epoch: (await settings.access()).epoch });
    }, source);
    await deny('gitlab');
    await assert.rejects(page.evaluate(card => window.flow.inbox.decide({
      id: card.id, version: card.version, digest: card.digest, decision: 'approve',
    }), card));
    await deny('sentry');
    assert.equal((await page.evaluate(id => window.flow.runs.get(id), card.runId)).status, 'cancelled');
    assert.deepEqual(await page.evaluate(() => window.flow.inbox.drafts()), []);
    await app.close();
    app = undefined;
    assert.deepEqual(await readdir(join(home, 'workspace-alt/worktrees')), []);
  } finally {
    await app?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
});
