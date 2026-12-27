import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { openStorage } from '@flow/db';
import { graphInspection, nodeExecutable } from '@flow/engine';
import { callGateway, defaultPolicy, toolAuthority } from '@flow/mcp';
import { summaryGraph, workflowDocument } from '@flow/shared';
import { graphDigest } from '@flow/config';
import { createRedactor } from '@flow/logging';
import { createHost } from '../../codex-host/dist/host.js';
import { startGateway } from '../../mcp-gateway/dist/server.js';

const program = resolve('.turbo', 'tools-' + randomUUID() + '.mjs');
await build({ platform: 'node', format: 'esm', packages: 'external', bundle: true, outfile: program,
  stdin: { resolveDir: resolve('src'), contents: ['workflow-tools', 'workflow-catalog', 'workflow-tests', 'command-review', 'publication']
    .map(name => "export * from './" + name + "';").join('\n') } });
const api = await import(pathToFileURL(program).href).finally(() => rm(program));
const [versions, fixture, launcher] = await Promise.all([
  readFile('../../versions.json', 'utf8'), readFile('../codex-host/test/fixtures/workflow.json'),
  readFile('../../packages/engine/runtime/launcher.cjs', 'utf8'),
]);
const { codex, node, n8n } = JSON.parse(versions);
const runtime = () => ({ nodeMajor: node, version: n8n, launcher,
  extensions: resolve('../../packages/n8n-nodes-flow/dist/extensions'),
  node: resolve('../../packages/engine/.turbo/runtime', nodeExecutable),
  cli: resolve('../../packages/engine/.turbo/runtime/node_modules/n8n/bin/n8n') });
const root = await mkdtemp(join(await realpath(tmpdir()), 'flow-tools-'));
let db, host, gateway, tests, inspect;
try {
  for (const name of ['state/n8n', 'backups', 'workflows']) await mkdir(join(root, name), { recursive: true });
  db = await openStorage(root, { migrationsFolder: resolve('../../packages/db/migrations'), mode: 'replay' });
  const replies = new Map();
  host = createHost({ cwd: root, home: root, version: codex, workflowFixture: JSON.parse(fixture),
    transport: () => { throw new Error('Account access disabled'); }, post: message => replies.set(message.id, message) });
  const agent = async task => {
    const id = randomUUID();
    await host.handle({ method: 'graphAgent', id, task });
    return replies.get(id).answer;
  };
  const redactor = createRedactor();
  const catalog = api.workflowCatalog(root, db.graphs, redactor);
  tests = api.workflowTests({ live: false, home: root, catalog, history: db.graphs, runtime, agent,
    transcript: createHash('sha256').update(fixture).digest('hex') });
  const publication = api.publicationService(catalog, tests, db, () => {});
  inspect = graphInspection(root, runtime);
  const commands = api.commandReview(db, catalog, () => {}, () => {});
  let revoke = false;
  const tools = api.workflowTools({ catalog, list: catalog.list, inspect, tests,
    test: (args, check) => tests.test(args, () => {
      if (revoke) db.permissions.set('chat', 'workflow_test', 'deny');
      check();
    }), saved: () => {},
    request: publication.request, commands });
  const log = [];
  const auth = toolAuthority({
    operations: () => tools, current: subject => {
      if (!subject.runId) return true;
      const run = db.runs.get(subject.runId);
      return run.status === 'running' && run.workflowId === subject.workflowId;
    },
    audit(entry) { db.permissions.audit(entry); log.push(entry); },
    sensitive: value => redactor.containsSecret(value),
    policy: (role, name) => db.permissions.policy(role, name) ?? defaultPolicy(name),
  });
  gateway = await startGateway(() => {}, auth.respond);
  const subject = { threadId: randomUUID(), session: randomUUID(), role: 'chat' };
  const { lease, release } = auth.issue(gateway.endpoint, subject);
  const invoke = (name, args = {}) => callGateway(lease, { name, arguments: args }).catch(() => {
    throw new Error('Local MCP invocation rejected for ' + name);
  });
  const list = await callGateway(lease);
  assert.equal(list.tools.length, 15);
  for (const tool of list.tools) {
    assert.equal(tool.inputSchema.type, 'object');
    db.permissions.set('chat', tool.name, 'deny');
    await assert.rejects(invoke(tool.name));
    db.permissions.set('chat', tool.name, defaultPolicy(tool.name));
  }
  const found = await invoke('node_search', { query: 'Агент' });
  assert.equal(found.limited, false);
  assert.ok(found.items.some(item => item.id === 'agent'));
  const described = await invoke('node_describe', { id: 'agent' });
  assert.equal(described.limited, false);
  assert.equal(described.item.editable, true);
  console.log('Catalogue queries and deny checks for all workflow tools OK');
  const id = 'digest';
  const graph = summaryGraph(id, 'billing-api', 'billing');
  const target = ({ revision, digest }) => ({ id, version: { revision, digest } });
  assert.equal((await invoke('workflow_validate', { graph })).limited, false);
  assert.equal((await invoke('workflow_list')).items.length, 0);
  const first = target(await invoke('workflow_create', { graph }));
  assert.equal(first.version.revision, 1);
  for (const trigger of [{ kind: 'event', source: 'sentry', event: 'issue.created' }, { kind: 'chat' },
    { kind: 'schedule', cron: '0 9 * * 1-5', timeZone: 'Europe/Moscow', catchUp: true }]) {
    const { cardId } = await invoke('workflow_triggers', { ...first, trigger });
    const { version, digest, command } = db.commands.get(cardId);
    assert.deepEqual(command.action.graph.trigger, trigger);
    commands.decide({ id: cardId, version, digest, decision: 'reject' });
    assert.equal(catalog.get(id).draft.graph.trigger.kind, 'manual');
  }
  await assert.rejects(invoke('workflow_triggers', { ...first, trigger:
    { kind: 'schedule', cron: '0 9 31 2 *', timeZone: 'Europe/Moscow', catchUp: true } }));
  await assert.rejects(invoke('workflow_triggers', { ...first, trigger:
    { kind: 'schedule', cron: '0* 9 * * *', timeZone: 'UTC', catchUp: false } }));
  // Seed a published process exactly as for the digest below. The MCP
  // operation can propose a new draft only for the revision the human saw.
  const evening = { ...summaryGraph('evening', 'billing-api', 'billing'), name: 'Вечерняя сводка' };
  const original = catalog.save({ graph: evening, expected: null });
  const approved = { revision: original.revision, digest: original.digest };
  catalog.files.write(evening, false, null);
  db.graphs.apply(evening.id, approved, 'active');
  const move = { id: evening.id, version: approved, trigger: { kind: 'schedule', cron: '0 18 * * 1-5', timeZone: 'Europe/Moscow', catchUp: true } };
  const proposed = await invoke('workflow_triggers', move);
  const pending = db.commands.get(proposed.cardId);
  assert.equal(pending.status, 'pending');
  assert.deepEqual(pending.command.action.graph.trigger, move.trigger);
  assert.deepEqual(catalog.get(move.id).draft.graph, evening);
  const changed = catalog.save({ graph: { ...evening, name: 'Сводка перед уходом' }, expected: approved });
  const approve = item => commands.decide({ id: item.id, version: item.version, digest: item.digest, decision: 'approve' });
  assert.equal(approve(pending).status, 'expired');
  assert.deepEqual(catalog.get(move.id).draft, changed);
  await assert.rejects(invoke('workflow_triggers', move));
  const retry = await invoke('workflow_triggers', { ...move, version: { revision: changed.revision, digest: changed.digest } });
  assert.equal(approve(db.commands.get(retry.cardId)).status, 'approved');
  const moved = catalog.get(move.id);
  assert.deepEqual(moved.draft.graph.trigger, move.trigger);
  assert.equal(moved.draft.graph.name, changed.graph.name);
  assert.deepEqual(moved.published, original);
  assert.deepEqual(moved.applied, { ...approved, status: 'active' });
  console.log('Stale trigger expired, fresh approval changed the draft only');
  // S8-03: a process of the removed channels can be read, but no tool prepares a card for it.
  const old = workflowDocument.parse(JSON.parse(await readFile(resolve('../../packages/shared/test/fixtures/conversation.json'), 'utf8')));
  const removed = { revision: 1, digest: graphDigest(old) };
  db.graphs.remember({ ...removed, graph: old }, { by: 'user', tool: 'edit' }, () => catalog.files.write(old, false, null));
  db.graphs.apply(old.id, removed, 'active');
  assert.equal((await invoke('workflow_get', { id: old.id })).graph.name, old.name);
  await assert.rejects(invoke('workflow_triggers', { id: old.id, version: removed, trigger: { kind: 'manual' } }));
  await assert.rejects(invoke('workflow_update', { id: old.id, expected: removed, changes: [{ op: 'rename', name: 'Вопрос' }] }));
  console.log('A process of the removed channels is read only');
  const rename = { op: 'rename', name: 'Ежедневная сводка' };
  const expected = first.version;
  await assert.rejects(invoke('workflow_update', { id, expected, changes: [rename, { op: 'remove', node: 'absent' }] }));
  assert.deepEqual((await invoke('workflow_get', { id })).graph, graph);
  assert.equal((await invoke('workflow_history', { id })).items.length, 1);
  const second = target(await invoke('workflow_update', { id, expected, changes: [rename] }));
  const diff = await invoke('workflow_diff', { id, from: 1, to: 2 });
  assert.ok(diff.changes.length > 0 && !diff.limited);
  const third = target(await invoke('workflow_restore', { id, expected: second.version, revision: 1 }));
  assert.equal(third.version.revision, 3);
  await assert.rejects(invoke('workflow_publish', third));
  revoke = true;
  await assert.rejects(invoke('workflow_test', third));
  assert.equal(tests.checked(third), null);
  db.permissions.set('chat', 'workflow_test', 'allow');
  revoke = false;
  const { report } = await invoke('workflow_test', third);
  assert.equal(report.sent, 0);
  assert.equal(report.events, 3);
  const { cardId } = await invoke('workflow_publish', third);
  const card = db.publications.get(cardId);
  assert.equal(card.content.requester.origin, subject.threadId);
  assert.equal(card.status, 'pending');
  assert.equal(catalog.get(id).published, null);
  publication.decide({ id: cardId, decision: 'approve', version: card.version, digest: card.digest });
  // Isolate the protocol from deployment, which is covered in publication.mjs.
  db.publications.approved(cardId);
  catalog.files.write(graph, false, null);
  db.graphs.apply(id, third.version, 'active');
  for (const name of ['workflow_unpublish', 'workflow_archive']) {
    const next = await invoke(name, third);
    assert.equal(db.publications.get(next.cardId).status, 'pending');
    assert.equal(db.graphs.applied(id).status, 'active');
  }
  const run = db.runs.enqueue(id, { key: 'case', project: graph.project, source: 'manual',
    time: new Date().toISOString(), title: 'Тест' }, 0, third.version).run;
  const scope = { ...subject, role: 'analyst', runId: run.id, workflowId: id, threadId: randomUUID() };
  assert.throws(() => auth.issue(gateway.endpoint, scope));
  db.runs.claim(1, [id]);
  const bound = auth.issue(gateway.endpoint, scope);
  const suggestion = await callGateway(bound.lease, { name: 'workflow_update',
    arguments: { id, expected: third.version, changes: [rename] } });
  assert.equal(catalog.get(id).draft.graph.name, graph.name);
  const { version, digest } = db.commands.get(suggestion.cardId);
  commands.decide({ id: suggestion.cardId, version, digest, decision: 'approve' });
  assert.equal(catalog.get(id).draft.graph.name, rename.name);
  assert.equal(catalog.get(id).published.graph.name, graph.name);
  db.runs.finish(run.id, 'interrupted');
  await assert.rejects(callGateway(bound.lease, { name: 'workflow_get', arguments: { id } }));
  bound.release();
  release();
  for (const { name } of list.tools) {
    assert.ok(log.some(entry => entry.name === name && entry.status === 'completed'));
    assert.ok(log.some(entry => entry.name === name && entry.status === 'denied'));
  }
  console.log('15 tool results, atomic changes, real n8n test, approvals and workflow suggestion OK');
} finally {
  await Promise.all([host?.close(), gateway?.close(), tests?.close(), inspect?.close()]);
  db?.close();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
