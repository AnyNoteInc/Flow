import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { graphDigest, graphFiles } from '@flow/config';
import { openStorage } from '@flow/db';
import { connectSteps } from '@flow/shared';
import { more, saved, until } from './workflow.mjs';

// What versions of «Поток» before stage 8 left in a profile (S8-03, S8-04). The code that wrote it is gone, so it is written here.
const migrationsFolder = join(import.meta.dirname, '../../../../packages/db/migrations');
const actor = { by: 'user', tool: 'edit' };
const workflow = 'question';

/** A saved process with the card that asked to publish it; approved and applied unless it still waits for the person. */
function publishOld(db, home, graph, { channels = [], connections = [], waiting = false } = {}) {
  const version = { revision: 1, digest: graphDigest(graph) }, files = graphFiles(home);
  db.graphs.remember({ ...version, graph }, actor, () => files.write(graph, true, null));
  const report = { id: graph.id, version, testId: randomUUID(), ok: true, finishedAt: new Date().toISOString(), executionId: '1',
    fixture: 'a'.repeat(64), steps: graph.nodes.map(node => node.id), sent: 0, events: 1, channel: 'mail', summary: 'Проверка прошла' };
  const card = db.publications.create({ kind: 'publication', action: 'publish', workflowId: graph.id, name: graph.name, project: graph.project,
    trigger: graph.trigger, version, previous: null, draft: version, rights: db.publications.rights(graph.id), ...channels.length && { commGrant: 'c'.repeat(64) },
    author: actor, requester: actor, report, changes: [], channels, repositories: [], addresses: [], connections, codeNodes: [], agents: [] });
  if (waiting) return version;
  files.write(graph, false, null);
  db.publications.decide({ id: card.id, version: card.version, digest: card.digest, decision: 'approve' }, card.content);
  db.publications.checkpoint(card.id, 'applied', 'engine-old');
  db.graphs.apply(graph.id, version, 'active');
  return version;
}
/** Rows the stores of today no longer write. */
function raw(home, mode, write) {
  const file = new Database(join(home, 'flow.db'), { fileMustExist: true });
  try {
    file.prepare('ATTACH DATABASE ? AS runtime').run(join(home, 'state/runtime.db'));
    const owner = file.prepare('SELECT owner FROM runtime.threads WHERE mode=? LIMIT 1').pluck().get(mode);
    assert.ok(owner);
    return write(file, owner);
  } finally { file.close(); }
}
function watch(file, mode, owner, input) {
  const now = Date.now(), item = { id: randomUUID(), revision: 1, status: 'waiting', creator: 'user', createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 86_400_000).toISOString(), action: { kind: 'notify' }, onExpiry: 'notify', repeat: false, ...input };
  file.prepare('INSERT INTO watches(id,owner,mode,source,target,expires_at,definition) VALUES(?,?,?,?,?,?,?)')
    .run(item.id, owner, mode, item.source, item.target, now + 86_400_000, JSON.stringify(item));
}

/** The channels: a published process, its run that waits for an answer and an observation. */
export async function leaveChannels(home, mode) {
  const graph = JSON.parse(await readFile(join(import.meta.dirname, '../../../../packages/shared/test/fixtures/conversation.json'), 'utf8'));
  const db = await openStorage(home, { mode, migrationsFolder });
  let run;
  try {
    const version = publishOld(db, home, graph, { channels: ['mail'], connections: ['work-mail'] });
    run = db.runs.enqueue(workflow, { source: 'mail', key: 'letter', project: 'messages', title: 'Письмо о сроке', time: new Date().toISOString() }, 0, version).run.id;
    db.runs.claim(2, [workflow]);
  } finally { db.close(); }
  raw(home, mode, (file, owner) => {
    file.prepare("INSERT INTO runtime.steps(id,run_id,kind,status,started_at,node_id) VALUES(?,?,'communicate','waiting',?,'outgoing')").run(randomUUID(), run, Date.now());
    file.prepare("UPDATE runtime.runs SET status='waiting',execution_id='900001',engine_workflow='engine-old' WHERE id=?").run(run);
    watch(file, mode, owner, { source: 'mail', project: 'messages', target: randomUUID(), condition: { event: 'mail.reply' } });
  });
  return run;
}

const position = index => [index * 250, 0];
const errors = (id, name, trigger, extra = []) => {
  const nodes = [
    { id: 'collect', name: 'Ошибки', type: 'collect', parameters: { source: 'sentry', connection: 'errors' } },
    { id: 'analyst', name: 'Аналитик', type: 'agent', parameters: { role: 'analyst', model: 'default', prompt: 'Сгруппируй ошибки за сутки.' } },
    ...extra, { id: 'draft', name: 'Черновик', type: 'draft', parameters: { channel: 'jira' } },
  ].map((node, index) => ({ ...node, position: position(index) }));
  return { schemaVersion: 1, id, name, project: 'checkout', trigger, nodes, connections: connectSteps(nodes) };
};
/** Every kind of connection, by the name of its row, with the secrets it had in the keychain. */
export const oldConnections = {
  mail: ['exchange', 'company.mail.password'], phone: ['telegram', 'company.phone.apiHash', 'telegram-db.phone'], errors: ['sentry', 'company.errors.token'],
  code: ['gitlab', 'company.code.token'], tasks: ['jira', 'company.tasks.token', 'company.tasks.password'], boards: ['grafana', 'company.boards.token'],
  logs: ['elasticsearch', 'company.logs.key', 'company.logs.password'], traces: ['jaeger', 'company.traces.token'],
};

/**
 * The company systems of the released app before S8-04: the connections, a process started by an error of Sentry, another that
 * waits for its publication, «Разбор ошибок» stopped at the approval of its change, a repository of GitLab, observations and cards.
 */
export async function leaveCompany(home) {
  const db = await openStorage(home, { mode: 'live', migrationsFolder });
  const left = { trigger: 'night-errors', waiting: 'issue-reply', copy: 'workspace/worktrees/' };
  let card;
  try {
    publishOld(db, home, errors(left.trigger, 'Ночные ошибки', { kind: 'event', source: 'sentry', event: 'issue.created' }), { connections: ['errors'] });
    publishOld(db, home, errors(left.waiting, 'Ответ в задаче', { kind: 'manual' },
      [{ id: 'wait', name: 'Ожидание ответа', type: 'wait', parameters: { source: 'gitlab', target: 'mr-58', timeoutMinutes: 60 } }]), { connections: ['errors'], waiting: true });
    db.repos.save({ id: 'checkout', remote: 'https://git.company.test/shop/checkout.git', source: 'clone', perimeter: false, enabled: true, defaultBranch: 'main', setup: 'npm ci',
      test: 'npm test', launch: 'npm run dev', address: 'http://localhost:5173/', links: { sentryProject: 'checkout' }, agents: ['analyst', 'developer'],
      workflows: ['sentry-fix', left.trigger] }, null, db.access.epoch());
    db.routing.save({ id: 'company-errors', revision: 0, source: 'sentry', project: 'checkout', eventType: 'issue.created', state: 'unresolved',
      workflowId: left.trigger, priority: 5, windowMinutes: 60, inbox: 'direct', enabled: true });
    const time = new Date().toISOString();
    left.run = db.runs.enqueue('sentry-fix', { source: 'sentry', eventType: 'issue.created', key: 'sentry-7', project: 'checkout', title: 'TypeError: total is undefined', time,
      externalId: '7', fingerprint: 'b'.repeat(64), issue: { type: 'issue.created', externalId: '7', shortId: 'CHECKOUT-7', fingerprint: 'b'.repeat(64),
        link: 'https://sentry.company.test/organizations/acme/issues/7/' } }, 5).run.id;
    db.runs.claim(5, ['sentry-fix']);
    db.runs.bind(left.run, '900002', 'engine-old');
    db.runs.begin(left.run, 'approval');
    card = db.inbox.create(left.run, { kind: 'change', issue: 'CHECKOUT-7', project: 'checkout', round: 1, report: 'Сумма начиналась без нуля.', review: 'Причина устранена.',
      diff: ['diff --git a/total.ts b/total.ts', '--- a/total.ts', '+++ b/total.ts', '@@ -1 +1 @@', '-reduce(add)', '+reduce(add, 0)', ''].join('\n'),
      tests: ['npm test · пройдены за 3 с'], verification: { mode: 'skipped', message: 'Проверка в браузере пропущена.', screenshots: [] }, draft: 'Исправили расчёт суммы.',
      target: { repository: 'shop/checkout', branch: 'flow/fix-' + left.run, base: 'main' } });
  } finally { db.close(); }
  left.copy += left.run;
  await mkdir(join(home, left.copy), { recursive: true });
  await writeFile(join(home, left.copy, 'total.ts'), 'unpushed work\n');
  raw(home, 'live', (file, owner) => {
    const now = Date.now();
    file.prepare("UPDATE runtime.inbox_items SET review_owner=? WHERE id=?").run(owner, card.id);
    file.prepare("UPDATE runtime.steps SET status='waiting' WHERE run_id=?").run(left.run);
    file.prepare("UPDATE runtime.runs SET status='waiting' WHERE id=?").run(left.run);
    file.prepare("INSERT INTO runtime.issue_comments(id,run_id,mode,owner,origin,issue,body,status,created_at) VALUES(?,?,'live',?,'user','PAY-12','Исправлено','pending',?)")
      .run(randomUUID(), left.run, owner, now);
    watch(file, 'live', owner, { source: 'jira', project: 'pay', target: 'PAY-12', condition: { event: 'issue.status', value: 'Done' } });
    watch(file, 'live', owner, { source: 'gitlab', project: 'checkout', target: 'mr-58', condition: { event: 'mr.comment', meaning: 'Назван срок' } });
    watch(file, 'live', owner, { source: 'sentry', project: 'checkout', target: '7', condition: { event: 'issue.regression' } });
    const input = { source: 'jira', project: 'pay', target: 'PAY-13', condition: { event: 'issue.comment' }, action: { kind: 'notify' }, onExpiry: 'notify', repeat: false };
    file.prepare("INSERT INTO runtime.inbox_items(id,mode,title,status,created_at,content) VALUES(?,'live','Наблюдение','pending',?,?)").run(randomUUID(), now,
      JSON.stringify({ kind: 'watchProposal', owner, proposal: { operation: { op: 'create', input }, role: 'chat', threadId: randomUUID(), rights: 'd'.repeat(64) } }));
    for (const [name, [kind]] of Object.entries(oldConnections))
      file.prepare('INSERT INTO company_connections(name,kind,document,revision,updated_at) VALUES(?,?,?,1,?)').run(name, kind, JSON.stringify({ kind, name }), now);
  });
  return left;
}

/** The person writes to the chat once: observations belong to the account their sessions are kept for. */
export async function writeOnce(page) {
  await page.evaluate(async () => {
    const { chat } = window.flow;
    await chat.send({ threadId: 'main', generation: (await chat.state('main')).generation, text: 'Проверка связи' });
  });
  await until(page, async () => !(await window.flow.chat.state('main')).busy);
}

/** An observation of a removed connection in the released app: it is closed and points to the new kind (S8-10). */
export async function meetOldWatch(page, name) {
  await page.getByRole('button', { name: /^Показать завершённые/ }).or(page.getByRole('button', { name: 'Скрыть завершённые' })).waitFor();
  const ended = page.getByRole('button', { name: /^Показать завершённые/ });
  if (await ended.count()) await ended.click();
  await page.getByRole('option', { name: new RegExp('^' + name) }).click();
  const watch = page.getByRole('article', { name, exact: true });
  await watch.getByText(/^Это наблюдение работало через подключение, которого больше нет, и закрыто/).waitFor();
  assert.deepEqual(await watch.getByRole('button').allTextContents(), ['Новое наблюдение']);
}

/** Opens the old profile, checks what became of the channels and lets the person repair their process and archive it. */
export async function meetOldProcess(home, page, run, live = false) {
  const runtime = new Database(join(home, 'state/runtime.db'), { fileMustExist: true, readonly: true });
  try { assert.equal(runtime.prepare('SELECT status FROM runs WHERE id=?').pluck().get(run), 'interrupted'); } finally { runtime.close(); }
  assert.deepEqual(await page.evaluate(async id => (await window.flow.runs.list()).filter(item => item.id === id), run), []);

  const open = async () => {
    await page.getByRole('link', { name: 'Процессы', exact: true }).click();
    await page.getByRole('link', { name: /^Открыть схему «Уточнить срок»/ }).click();
  };
  await open();
  await page.getByText(/^Этот процесс работал с каналами связи.* Их в «Потоке» больше нет, поэтому он не запускается\./).waitFor();
  await page.getByRole('status').filter({ hasText: /^Не запускается/ }).waitFor();
  for (const name of ['Запустить', 'Запустить версию 1', 'Опубликовать'])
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
  await page.getByRole('button', { name: 'Убрать эти шаги', exact: true }).click();
  await until(page, async id => (await window.flow.workflows.get(id)).draft.revision === 2, workflow);
  await saved(page);
  await page.getByRole('button', { name: 'Проверить', exact: true }).waitFor();
  const repaired = await page.evaluate(id => window.flow.workflows.get(id), workflow);
  assert.deepEqual([repaired.draft.revision, repaired.draft.graph.nodes.map(node => node.type), repaired.applied.revision], [2, ['agent', 'draft'], 1]);

  await page.getByRole('link', { name: 'Наблюдения', exact: true }).click();
  if (live) await meetOldWatch(page, 'Почта · Беседа');
  else {
    const watch = page.getByRole('article', { name: /Беседа$/ });
    await watch.getByText('Каналов связи в «Потоке» больше нет, поэтому наблюдение снято.').waitFor();
    assert.equal(await watch.getByRole('button').count(), 0);
  }

  await open();
  await more(page, 'Убрать в архив');
  await page.getByRole('button', { name: 'В архив', exact: true }).click();
  await page.getByText(/Решение принято/).waitFor();
  await until(page, async id => (await window.flow.workflows.get(id)).applied.status === 'archived', workflow);
}
