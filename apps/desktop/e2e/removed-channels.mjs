import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { graphDigest, graphFiles } from '@flow/config';
import { openStorage } from '@flow/db';
import { dailyMailGraph } from '@flow/shared';
import { companyPackage } from './support/company-package.mjs';
import { launch, launchCompany } from './support/launch.mjs';
import { until, prepareSummary } from './support/workflow.mjs';

const workflow = 'question';

/** What an older «Поток» left in a profile: its process, a run that waits for an answer and an observation. */
async function leaveChannels(home, mode) {
  const graph = JSON.parse(await readFile(join(import.meta.dirname, '../../../packages/shared/test/fixtures/conversation.json'), 'utf8'));
  const version = { revision: 1, digest: graphDigest(graph) };
  const actor = { by: 'user', tool: 'edit' }, now = Date.now();
  const db = await openStorage(home, { mode, migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  let run;
  try {
    const files = graphFiles(home);
    db.graphs.remember({ ...version, graph }, actor, () => files.write(graph, true, null));
    files.write(graph, false, null);
    const report = { id: workflow, version, testId: randomUUID(), ok: true, finishedAt: new Date(now).toISOString(), executionId: '1',
      fixture: 'a'.repeat(64), steps: graph.nodes.map(node => node.id), sent: 0, events: 1, channel: 'mail', summary: 'Вопрос о сроке' };
    const card = db.publications.create({ kind: 'publication', action: 'publish', workflowId: workflow, name: graph.name, project: graph.project,
      trigger: graph.trigger, version, previous: null, draft: version, rights: db.publications.rights(workflow), commGrant: 'c'.repeat(64),
      author: actor, requester: actor, report, changes: [], channels: ['mail'], repositories: [], addresses: [], connections: ['work-mail'], codeNodes: [], agents: [] });
    db.publications.decide({ id: card.id, version: card.version, digest: card.digest, decision: 'approve' }, card.content);
    db.publications.checkpoint(card.id, 'applied', 'engine-old');
    db.graphs.apply(workflow, version, 'active');
    run = db.runs.enqueue(workflow, { source: 'mail', key: 'letter', project: 'messages', title: 'Письмо о сроке', time: new Date(now).toISOString() }, 0, version).run.id;
    db.runs.claim(2, [workflow]);
  } finally { db.close(); }

  const file = new Database(join(home, 'flow.db'), { fileMustExist: true });
  try {
    file.prepare('ATTACH DATABASE ? AS runtime').run(join(home, 'state/runtime.db'));
    file.prepare("INSERT INTO runtime.steps(id,run_id,kind,status,started_at,node_id) VALUES(?,?,'communicate','waiting',?,'outgoing')").run(randomUUID(), run, now);
    file.prepare("UPDATE runtime.runs SET status='waiting',execution_id='900001',engine_workflow='engine-old' WHERE id=?").run(run);
    const owner = file.prepare('SELECT owner FROM runtime.threads WHERE mode=? LIMIT 1').pluck().get(mode);
    const watch = { id: randomUUID(), revision: 1, status: 'waiting', creator: 'user', createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 86_400_000).toISOString(),
      source: 'mail', project: 'messages', target: randomUUID(), condition: { event: 'mail.reply' }, action: { kind: 'notify' }, onExpiry: 'notify', repeat: false };
    assert.ok(owner);
    file.prepare("INSERT INTO watches(id,owner,mode,source,target,expires_at,definition) VALUES(?,?,?,'mail',?,?,?)")
      .run(watch.id, owner, mode, watch.target, now + 86_400_000, JSON.stringify(watch));
  } finally { file.close(); }
  return run;
}

/** The person writes to the chat once: observations belong to the account their sessions are kept for. */
async function writeOnce(page) {
  await page.evaluate(async () => {
    const { chat } = window.flow;
    await chat.send({ threadId: 'main', generation: (await chat.state('main')).generation, text: 'Проверка связи' });
  });
  await until(page, async () => !(await window.flow.chat.state('main')).busy);
}

/** Opens the old profile, checks what became of the channels and lets the person repair their process and archive it. */
async function meetOldProcess(home, page, run) {
  const runtime = new Database(join(home, 'state/runtime.db'), { fileMustExist: true, readonly: true });
  try { assert.equal(runtime.prepare('SELECT status FROM runs WHERE id=?').pluck().get(run), 'interrupted'); } finally { runtime.close(); }
  assert.deepEqual(await page.evaluate(async id => (await window.flow.runs.list()).filter(item => item.id === id), run), []);

  const open = async () => {
    await page.getByRole('link', { name: 'Процессы', exact: true }).click();
    await page.getByRole('link', { name: /^Открыть схему «Уточнить срок»/ }).click();
  };
  await open();
  await page.getByText('Этот процесс работал с каналами связи. Их в «Потоке» больше нет, поэтому он не запускается.').waitFor();
  await page.getByText('Не запускается', { exact: true }).waitFor();
  for (const name of ['Протестировать', 'Запустить версию 1', 'На согласование'])
    assert.equal(await page.getByRole('button', { name, exact: true }).count(), 0, name);
  assert.deepEqual(await page.evaluate(async id => {
    const { workflows, runs } = window.flow;
    const { applied, draft } = await workflows.get(id);
    const version = { revision: applied.revision, digest: applied.digest };
    const fails = action => action.then(() => false, () => true);
    return [await fails(runs.start({ workflowId: id, version })), await fails(workflows.requestPublication({ id, version, action: 'publish' })),
      await fails(workflows.saveDraft({ graph: { ...draft.graph, name: 'Другое имя' }, expected: { revision: draft.revision, digest: draft.digest } }))];
  }, workflow), [true, true, true]);

  // One button leaves a valid draft; the published version stays as it was.
  await page.getByRole('button', { name: 'Убрать шаги связи', exact: true }).click();
  await page.getByRole('button', { name: 'Протестировать', exact: true }).waitFor();
  const repaired = await page.evaluate(id => window.flow.workflows.get(id), workflow);
  assert.deepEqual([repaired.draft.revision, repaired.draft.graph.nodes.map(node => node.type), repaired.applied.revision], [2, ['agent', 'draft'], 1]);

  await page.getByRole('link', { name: 'Наблюдения', exact: true }).click();
  const watch = page.getByRole('article', { name: /Беседа$/ });
  await watch.getByText('Каналов связи в «Потоке» больше нет, поэтому наблюдение снято.').waitFor();
  assert.equal(await watch.getByRole('button').count(), 0);

  await open();
  await page.getByRole('button', { name: 'Запросить архивацию', exact: true }).click();
  await page.getByRole('button', { name: 'В архив', exact: true }).click();
  await page.getByText(/Решение принято/).waitFor();
  await until(page, async id => (await window.flow.workflows.get(id)).applied.status === 'archived', workflow);
}

test('a training profile with the removed channels opens, repairs its old process and goes on with the others', { timeout: 300_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-channels-'));
  let desktop, page;
  const errors = [];
  const open = async () => {
    desktop = await launch(home, { engine: true });
    page = await desktop.firstWindow();
    page.setDefaultTimeout(15_000);
    page.on('pageerror', error => errors.push(error.message));
  };
  try {
    await open();
    await prepareSummary(page);
    await writeOnce(page);
    await desktop.close();
    desktop = undefined;
    const run = await leaveChannels(home, 'replay');

    await open();
    await page.getByRole('link', { name: 'Процессы', exact: true }).click();
    await page.locator('.engine-panel [data-state=ready]').waitFor({ timeout: 80_000 });
    await page.getByRole('link', { name: /^Открыть схему «Утренняя сводка»/ }).click();
    await page.getByText('Активна версия 1', { exact: true }).waitFor({ timeout: 60_000 });
    await page.getByRole('button', { name: 'Запустить версию 1', exact: true }).click();
    await page.locator('.run-detail > header [data-run=completed]').first().waitFor({ timeout: 40_000 });
    await meetOldProcess(home, page, run);
    assert.deepEqual(errors, []);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
});

// The rehearsal build runs the live handlers and keeps its secrets in a file of the profile, so what leaves the keychain can be seen.
test('a live profile forgets the connections of the channels with their secrets and keeps the mail summary',
  { timeout: 300_000, skip: process.platform !== 'darwin' && 'Apple Mail requires macOS' }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-channels-'));
  const vaultFile = join(home, 'state/test-vault.json');
  const graph = dailyMailGraph();
  let desktop, page;
  const errors = [];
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
    await page.evaluate(async graph => {
      const { workflows, inbox } = window.flow;
      const { revision, digest } = await workflows.saveDraft({ graph, expected: null });
      const target = { id: graph.id, version: { revision, digest } };
      const report = await workflows.test({ ...target, testId: crypto.randomUUID() });
      if (!report.ok) throw new Error('Rehearsal of the summary failed');
      const { id } = await workflows.requestPublication({ ...target, action: 'publish' });
      const card = (await inbox.publications()).find(item => item.id === id);
      await inbox.decidePublication({ id: card.id, version: card.version, digest: card.digest, decision: 'approve' });
    }, graph);
    await writeOnce(page);
    await desktop.close();
    desktop = undefined;
    const run = await leaveChannels(home, 'live');
    const file = new Database(join(home, 'flow.db'), { fileMustExist: true });
    try {
      for (const [name, kind] of [['work-mail', 'exchange'], ['phone', 'telegram']])
        file.prepare('INSERT INTO company_connections(name,kind,document,revision,updated_at) VALUES(?,?,?,1,?)').run(name, kind, JSON.stringify({ kind, name }), Date.now());
    } finally { file.close(); }
    const secrets = ['company.phone.apiHash', 'telegram-db.phone', 'company.work-mail.password'];
    const others = existsSync(vaultFile) ? JSON.parse(await readFile(vaultFile, 'utf8')) : {};
    const cipher = 'b2xkIGNpcGhlcg==';
    await writeFile(vaultFile, JSON.stringify({ ...others, 'company.gitlab.token': cipher, ...Object.fromEntries(secrets.map(name => [name, cipher])) }), { mode: 0o600 });
    const session = join(home, 'state/telegram', 'ab12'.repeat(6));
    await mkdir(session, { recursive: true });
    await writeFile(join(session, 'db.sqlite'), 'old session');

    await open();
    const rows = () => {
      const db = new Database(join(home, 'flow.db'), { fileMustExist: true, readonly: true });
      try { return db.prepare('SELECT name FROM company_connections').pluck().all(); } finally { db.close(); }
    };
    for (let i = 0; i < 100 && (rows().length || existsSync(session)); i++) await delay(100);
    assert.deepEqual(rows(), []);
    assert.equal(existsSync(session), false);
    const left = Object.keys(JSON.parse(await readFile(vaultFile, 'utf8')));
    assert.deepEqual(secrets.filter(name => left.includes(name)), []);
    assert.ok(left.includes('company.gitlab.token'));

    await page.getByRole('link', { name: 'Процессы', exact: true }).click();
    await page.getByRole('link', { name: 'Открыть схему «' + graph.name + '»' }).click();
    await page.getByText('Активна версия 1', { exact: true }).waitFor({ timeout: 60_000 });
    assert.equal((await page.evaluate(() => window.flow.schedules.list())).find(item => item.workflowId === graph.id).available, true);
    await meetOldProcess(home, page, run);
    assert.deepEqual(errors, []);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
});
