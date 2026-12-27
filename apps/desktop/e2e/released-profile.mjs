import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { dailyMailGraph } from '@flow/shared';
import { companyPackage } from './support/company-package.mjs';
import { launchCompany } from './support/launch.mjs';
import { leaveChannels, leaveCompany, meetOldProcess, meetOldWatch, oldConnections, writeOnce } from './support/old-profile.mjs';
import { publishDraft, saved, tile, until } from './support/workflow.mjs';

// S8-03, S8-04: a profile of the released app of before. The rehearsal build runs the live handlers and keeps its secrets in
// a file of the profile, so what leaves the keychain can be seen.
test('a profile of the released app opens without its connections: their secrets go, old processes explain themselves and can be repaired',
  { timeout: 420_000, skip: process.platform !== 'darwin' && 'Apple Mail requires macOS' }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-released-'));
  const vaultFile = join(home, 'state/test-vault.json');
  const mail = dailyMailGraph();
  let desktop, page;
  const errors = [];
  const menu = name => page.getByRole('link', { name, exact: true }).click();
  try {
    const build = await companyPackage();
    const open = async () => {
      desktop = await launchCompany(home, build);
      page = await desktop.firstWindow();
      page.setDefaultTimeout(15_000);
      page.on('pageerror', error => errors.push(error.message));
      await until(page, async () => (await window.flow.engine.status()).state === 'ready' && !!(await window.flow.chat.state('main')).route, undefined, 80_000);
    };
    await open();
    await page.evaluate(graph => window.flow.workflows.saveDraft({ graph, expected: null }), mail);
    await publishDraft(page, mail.id);
    await writeOnce(page);
    await desktop.close();
    desktop = undefined;

    const question = await leaveChannels(home, 'live');
    const left = await leaveCompany(home);
    const gone = Object.values(oldConnections).flatMap(([, ...secrets]) => secrets);
    const kept = existsSync(vaultFile) ? JSON.parse(await readFile(vaultFile, 'utf8')) : {};
    const cipher = 'b2xkIGNpcGhlcg==';
    // The key of an MCP server and a secret no row names are not of these connections.
    const others = { 'mcp.docs.token': cipher, 'company.other.token': cipher };
    await writeFile(vaultFile, JSON.stringify({ ...kept, ...others, ...Object.fromEntries(gone.map(name => [name, cipher])) }), { mode: 0o600 });
    const session = join(home, 'state/telegram', 'ab12'.repeat(6));
    await mkdir(session, { recursive: true });
    await writeFile(join(session, 'db.sqlite'), 'old session');

    await open();
    // Every secret goes, then the row that names it.
    const stored = (file, sql) => {
      const db = new Database(join(home, file), { fileMustExist: true, readonly: true });
      try { return db.prepare(sql).pluck().all(); } finally { db.close(); }
    };
    const rows = () => stored('flow.db', 'SELECT name FROM company_connections');
    for (let i = 0; i < 100 && (rows().length || existsSync(session)); i++) await delay(100);
    assert.deepEqual(rows(), []);
    assert.equal(existsSync(session), false);
    const vault = Object.keys(JSON.parse(await readFile(vaultFile, 'utf8')));
    assert.deepEqual(gone.filter(name => vault.includes(name)), []);
    assert.deepEqual(Object.keys(others).filter(name => !vault.includes(name)), []);

    // The unfinished «Разбор ошибок» ended, its card went to the history and its working copy stayed on the disk.
    assert.deepEqual(stored('state/runtime.db', `SELECT status FROM runs WHERE id='${left.run}'`), ['interrupted']);
    assert.equal(await readFile(join(home, left.copy, 'total.ts'), 'utf8'), 'unpushed work\n');
    await menu('Входящие');
    const inbox = page.getByRole('navigation', { name: 'Входящие' });
    assert.equal(await inbox.getByRole('link', { name: 'Черновики' }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Принять', exact: true }).count(), 0);
    // The proposal and the comment are gone. What was followed is named once, on the card that says it ended (S8-10).
    await page.getByRole('article', { name: 'Наблюдение · Старые наблюдения закрыты' }).getByText('Jira · PAY-12, GitLab · mr-58, Sentry · 7').waitFor();
    assert.equal(await page.getByText(/PAY-13|Исправлено/).count(), 0);
    assert.equal(await page.getByRole('article').filter({ hasText: 'PAY-12' }).count(), 1);
    await inbox.getByRole('link', { name: 'История' }).click();
    const card = page.getByRole('article', { name: 'TypeError: total is undefined' });
    await card.getByText('Прогон прерван', { exact: true }).waitFor();
    await card.getByRole('link', { name: 'Открыть прогон' }).click();
    await page.getByText('CHECKOUT-7', { exact: true }).first().waitFor();
    // Its built-in scheme is gone.
    assert.equal(await page.getByRole('link', { name: 'Схема', exact: true }).count(), 0);

    // No panel is left that needs an event of Sentry, GitLab or Jira.
    await menu('Процессы');
    await page.getByRole('link', { name: 'Открыть схему «Ночные ошибки»' }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Правила событий' }).count(), 0);
    assert.equal(await page.getByRole('link', { name: /Разбор ошибок/ }).count(), 0);
    assert.deepEqual(await page.evaluate(async id => {
      const { chat, repos, workflows, runs, connectors } = window.flow;
      const { targets, projects } = await repos.list({ generation: (await chat.state('main')).generation });
      const { applied } = await workflows.get(id);
      const refused = action => action.then(() => false, () => true);
      return [targets, projects, await refused(runs.start({ workflowId: id, version: { revision: applied.revision, digest: applied.digest } })),
        await refused(runs.start({ workflowId: 'sentry-fix' })), await refused(connectors.sample({ source: 'jira', action: 'done' }))];
    }, left.trigger), [[], [], true, true, true]);

    // The process an error started: one press leaves what still works, and it goes through its check and publication again.
    await page.getByRole('link', { name: 'Открыть схему «Ночные ошибки»' }).click();
    await page.getByText('Этот процесс работал с каналами связи или с подключениями к Sentry, Jira и GitLab. Их в «Потоке» больше нет, поэтому он не запускается.').waitFor();
    await page.getByText(/его можно будет запускать вручную\./).waitFor();
    await page.getByRole('button', { name: 'Убрать эти шаги', exact: true }).click();
    await until(page, async id => (await window.flow.workflows.get(id)).draft.graph.trigger.kind === 'manual', left.trigger);
    await saved(page);
    await page.getByText(/^В опубликованной версии есть шаги, которых в «Потоке» больше нет/).waitFor();
    await tile(page, 'Запуск').click();
    await page.getByRole('combobox', { name: 'Как запускать' }).click();
    assert.deepEqual(await page.getByRole('option').allTextContents(), ['Вручную', 'По расписанию', 'Из чата']);
    await page.keyboard.press('Escape');
    const repaired = await page.evaluate(id => window.flow.workflows.get(id), left.trigger);
    assert.deepEqual([repaired.draft.graph.trigger.kind, repaired.draft.graph.nodes.map(node => node.type)], ['manual', ['agent', 'draft']]);
    const version = await publishDraft(page, left.trigger);
    await until(page, async id => (await window.flow.workflows.get(id)).deployment === 'ready', left.trigger, 60_000);
    const { runId } = await page.evaluate(input => window.flow.runs.start(input), { workflowId: left.trigger, version });
    await until(page, async id => (await window.flow.runs.get(id)).status === 'completed', runId, 60_000);

    // One that only waited for its publication cannot get it any more.
    assert.equal(await page.evaluate(async id => {
      const { inbox } = window.flow, old = (await inbox.publications()).find(item => item.content.workflowId === id && item.status === 'pending');
      if (!old) return 'gone';
      return inbox.decidePublication({ id: old.id, version: old.version, digest: old.digest, decision: 'approve' }).then(item => item.status, () => 'refused');
    }, left.waiting) === 'approved', false);

    await menu('Наблюдения');
    for (const name of ['Jira · PAY-12', 'GitLab · mr-58', 'Sentry · 7']) await meetOldWatch(page, name);

    await menu('Активность');
    await page.getByRole('region', { name: 'Разбивка за год' }).or(page.locator('.activity-breakdown')).first().waitFor();
    assert.equal(await page.getByText('Расход токенов').count(), 0);
    await page.evaluate(() => { window.location.hash = '#/settings?group=permissions'; });
    await page.getByRole('combobox', { name: 'Чьи права', exact: true }).waitFor();
    assert.equal(await page.getByText(/trace_get|metrics_query|logs_search/).count(), 0);

    // The mail summary goes on, and the process of the channels is repaired and archived as before.
    await menu('Процессы');
    await page.getByRole('link', { name: 'Открыть схему «' + mail.name + '»' }).click();
    await page.getByRole('status').filter({ hasText: /^Опубликован/ }).waitFor({ timeout: 60_000 });
    assert.equal((await page.evaluate(() => window.flow.schedules.list())).find(item => item.workflowId === mail.id).available, true);
    await meetOldProcess(home, page, question, true);
    assert.deepEqual(errors, []);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
});
