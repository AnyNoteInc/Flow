import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { graphDigest } from '@flow/config';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { connectSteps, dailyMailGraph, defaultPresets, isExchangeMail, stepSource, summaryGraph, type GraphRevision, type WorkflowDocument, type WorkflowTestReport } from '@flow/shared';
import { workflowCatalog, type WorkflowCatalog } from './workflow-catalog';
import { workflowDeployments } from './deployments';
import { graphReferences, publicationService, revisionOf, type PublicationService } from './publication';
import { summaryFixture, testedProfiles } from './summary';
import { oldConversation } from './test-conversation';

const graph = summaryGraph('sample', 'billing-api', 'billing');
const fixtures = summaryFixture('b'.repeat(64));
const { id } = graph;
const profiles = (graph: WorkflowDocument) => testedProfiles(graph);
let home: string;
let db: Storage;
let catalog: WorkflowCatalog;
let service: PublicationService;
let version: GraphRevision;
let report: WorkflowTestReport;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'flow-publication-'));
  for (const folder of ['state', 'backups', 'workflows']) mkdirSync(join(home, folder));
  db = await openStorage(home, { migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations'), mode: 'replay' });
  catalog = workflowCatalog(home, db.graphs, createRedactor());
  service = publicationService(catalog, {
    validate: fixtures.validate, checked: input => db.graphs.tested(input.id, input.version), profiles,
  }, db, vi.fn());
  version = revisionOf(catalog.save({ graph, expected: null }));
  report = { id, version, testId: randomUUID(), ok: true, finishedAt: new Date().toISOString(), executionId: '1',
    fixture: fixtures.fixture, steps: graph.nodes.map(node => node.id), sent: 0, events: 3, channel: 'billing', summary: '3 ошибки' };
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });
function request() {
  return service.request({ id, version, action: 'publish' });
}
function pending() {
  db.graphs.recordTest(report);
  const card = db.publications.get(request().id);
  return { decision: 'approve' as const, digest: card.digest, id: card.id, version: card.version };
}
function change(sql: string, runtime = false) {
  const file = new Database(join(home, runtime ? 'state/runtime.db' : 'flow.db'), { fileMustExist: true });
  try { file.exec(sql); } finally { file.close(); }
}

it('discloses the actual observation even when an author hides its purpose in the step name', () => {
  function propose(timeoutMinutes: number) {
    const next = structuredClone(graph);
    next.nodes.splice(2, 0, { id: 'response', name: 'Проверка', type: 'wait', position: [450, 0],
      parameters: { source: 'gitlab', target: 'mr-17', timeoutMinutes } });
    next.connections = connectSteps(next.nodes);
    version = revisionOf(catalog.save({ graph: next, expected: version }));
    report = { ...report, testId: randomUUID(), version, steps: next.nodes.map(n => n.id) };
    const card = pending();
    const { content } = db.publications.get(card.id);
    expect(content.connections).toContain('gitlab');
    expect(content.connections).toEqual(graphReferences(next).connections);
    expect(content.changes).toContain('Ожидание ответа · gitlab · mr-17 · до ' + timeoutMinutes + ' мин.');
    return card;
  }
  const old = propose(1);
  const current = propose(60);
  expect(db.publications.get(old.id).status).toBe('expired');
  expect(service.decide(current).status).toBe('approved');
});

it('requires a matching complete test and immutable, single-use human receipt without creating a run or granting rights', () => {
  expect(request).toThrow('Fresh test');
  db.graphs.recordTest({ ...report, steps: ['analyst'] });
  expect(request).toThrow('Fresh test');
  const command = pending();
  const rights = db.publications.rights(id, version.revision);
  expect(request().id).toBe(command.id);
  expect(() => service.decide({ ...command, digest: 'f'.repeat(64) })).toThrow();
  expect(() => db.publications.approved(command.id)).toThrow();
  expect(service.decide(command).status).toBe('approved');
  expect(db.publications.approved(command.id).content.version).toEqual(version);
  expect(() => service.decide(command)).toThrow();
  expect(() => change('UPDATE approvals SET actor=\'other\'', true)).toThrow();
  expect(db.publications.rights(id, version.revision)).toBe(rights);
  expect(db.runs.list()).toEqual([]);
  expect(db.graphs.applied(id)).toBeNull();
  expect(catalog.files.read(id, false)).toBeUndefined();
});

it.each(['version', 'trigger', 'report', 'rights', 'schedule', 'file'] as const)(
  'expires the pending decision when %s changes', reason => {
    const command = pending();
    if (reason === 'version') catalog.save({ graph: { ...graph, name: 'Иная сводка' }, expected: version });
    if (reason === 'trigger') catalog.save({ graph: { ...graph, trigger: { kind: 'chat' } }, expected: version });
    if (reason === 'report') db.graphs.recordTest({ ...report, testId: randomUUID() });
    if (reason === 'rights') change("INSERT INTO permissions VALUES('analyst','memory_search','deny')");
    if (reason === 'schedule') change("INSERT INTO schedules(id,workflow_id,cron,time_zone,enabled) VALUES ('one','sample','0 7 * * *','UTC',1)");
    if (reason === 'file') catalog.files.write(graph, false, null);
    expect(service.decide(command).status).toBe('expired');
    expect(() => db.publications.approved(command.id)).toThrow();
    expect(service.list().find(item => item.id === command.id)?.status).toBe('expired');
    expect(db.graphs.applied(id)).toBeNull();
  });

// S8-11: one switch in the settings used to stop every process.
const elsewhere = {
  'a site allowed in the browser': "INSERT INTO permissions VALUES('browser-site','https://example.com','allow')",
  'a tool of another role': "INSERT INTO permissions VALUES('developer','memory_search','deny')",
  'a tool of a server for another role': "INSERT INTO permissions VALUES('peer:docs:developer','search','ask')",
  'Computer Use': "INSERT INTO permissions VALUES('application','computer','deny')",
  'a repository of another process': `INSERT INTO repos(id,remote,default_branch,perimeter,enabled,details)
    VALUES('other','git@example.com:other.git','main',0,1,'{"workflows":["another"]}')`,
};
const own = {
  'a tool of its role': "INSERT INTO permissions VALUES('analyst','memory_search','deny')",
  'a tool of a server for its role': "INSERT INTO permissions VALUES('peer:docs:analyst','search','ask')",
  'a server as a whole': "INSERT INTO permissions VALUES('peer:docs:domain','*','allow')",
  'its repository': `INSERT INTO repos(id,remote,default_branch,perimeter,enabled,details)
    VALUES('own','git@example.com:own.git','main',0,1,'{"workflows":["sample"]}')`,
};
it.each(Object.entries(elsewhere))('keeps the decision and the running process when %s changes', async (_, sql) => {
  const command = pending();
  change(sql);
  expect(service.decide(command).status).toBe('approved');
  const { api, create } = setupEngine();
  const deploy = create();
  await deploy.connect(api);
  change('DELETE FROM permissions; DELETE FROM repos');
  expect(deploy.state(id)).toBe('ready');
  expect(deploy.blocked(id)).toBeUndefined();
  await deploy.close();
});

it.each(Object.entries(own))('stops the process when %s changes, asks once and goes on when it is changed back', async (_, sql) => {
  service.decide(pending());
  const { api, create } = setupEngine();
  const deploy = create();
  await deploy.connect(api);
  change(sql);
  expect(deploy.state(id)).toBe('blocked');
  expect(deploy.blocked(id)).toBe('rights');
  expect(deploy.summary(id)).toMatchObject({ state: 'unavailable', blocked: 'rights' });
  expect(() => deploy.enqueue(id, version)).toThrow();
  service.renew(id);
  service.renew(id);
  expect(db.publications.list(true)).toHaveLength(1);
  change('DELETE FROM permissions; DELETE FROM repos');
  expect(deploy.state(id)).toBe('ready');
  await deploy.close();
});

it('approves the running version again while its draft is already another one', async () => {
  service.decide(pending());
  const { api, create, copies } = setupEngine();
  const deploy = create();
  await deploy.connect(api);
  const draft = revisionOf(catalog.save({ graph: { ...graph, name: 'Ещё не готово' }, expected: version }));
  change("INSERT INTO permissions VALUES('analyst','memory_search','ask')");
  service.renew(id);
  const card = db.publications.list(true)[0]!;
  expect(card.content).toMatchObject({ version, previous: { ...version, status: 'active' }, draft: null, report: { testId: report.testId },
    requester: { by: 'system', tool: 'rights' }, changes: expect.arrayContaining([expect.stringContaining('Настройки доступа')]) });
  service.decide({ id: card.id, digest: card.digest, version: card.version, decision: 'approve' });
  await deploy.apply(id);
  expect(deploy.state(id)).toBe('ready');
  expect(catalog.get(id)).toMatchObject({ published: version, draft });
  expect([...copies.values()].filter(copy => copy.active)).toHaveLength(1);
  // Refused once, the same question is not asked again. Other settings are another question.
  change("UPDATE permissions SET policy='deny'");
  service.renew(id);
  const next = db.publications.list(true)[0]!;
  service.decide({ id: next.id, digest: next.digest, version: next.version, decision: 'reject' });
  service.renew(id);
  expect(db.publications.list(true)).toEqual([]);
  change("INSERT INTO permissions VALUES('analyst','memory_read','deny')");
  service.renew(id);
  expect(db.publications.list(true)).toHaveLength(1);
  await deploy.close();
});

/** The version of the setup, approved and running. */
async function running() {
  service.decide(pending());
  const { api, create } = setupEngine();
  const deploy = create();
  await deploy.connect(api);
  expect(deploy.state(id)).toBe('ready');
  return deploy;
}
/** A next version with a passed check. */
function checkedDraft(next: WorkflowDocument) {
  const draft = revisionOf(catalog.save({ graph: next, expected: version }));
  db.graphs.recordTest({ ...report, version: draft, testId: randomUUID() });
  return draft;
}
const card = (target: GraphRevision, action: 'publish' | 'unpublish' = 'publish', actor?: { by: 'thread'; tool: string }) =>
  db.publications.get(service.request({ id, version: target, action }, actor).id);

it('says what happens to the memory of Codex, on the first card and when only that changes', async () => {
  const first = pending();
  expect(db.publications.get(first.id).content.memory).toBe(true);
  service.decide(first);
  const { api, create } = setupEngine();
  const deploy = create();
  await deploy.connect(api);
  const { content } = card(checkedDraft({ ...graph, memory: false }));
  expect(content).toMatchObject({ memory: false, changes: ['Память Codex → выключена'] });
  expect(db.graphs.history(id)[0]!.summary).toBe('Память Codex → выключена');
  await deploy.close();
});

it('leaves every pending card of the process alone when it would ask by itself', async () => {
  const deploy = await running();
  change("INSERT INTO permissions VALUES('analyst','memory_search','deny')");
  const next = card(checkedDraft({ ...graph, name: 'Новая сводка' }));
  service.renew(id);
  expect(db.publications.list(true).map(item => item.id)).toEqual([next.id]);
  service.decide({ id: next.id, digest: next.digest, version: next.version, decision: 'reject' });
  const stop = card(version, 'unpublish');
  service.renew(id);
  expect(db.publications.list(true).map(item => item.id)).toEqual([stop.id]);
  // A card the changed settings made void does not hold the question back.
  change("UPDATE permissions SET policy='ask'");
  service.renew(id);
  expect(db.publications.list(true).map(item => [item.content.action, item.content.requester.tool])).toEqual([['publish', 'rights']]);
  await deploy.close();
});

it('does not let an agent replace a card the person asked for', async () => {
  const deploy = await running();
  const agent = { by: 'thread', tool: 'workflow_publish' } as const;
  const stop = card(version, 'unpublish');
  const draft = checkedDraft({ ...graph, name: 'Из чата' });
  expect(() => card(draft, 'publish', agent)).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
  expect(card(version, 'unpublish', agent).id).toBe(stop.id);
  expect(db.publications.list(true).map(item => item.id)).toEqual([stop.id]);
  // The person may change the mind, and a card of the agent is no obstacle to anybody.
  service.decide({ id: stop.id, digest: stop.digest, version: stop.version, decision: 'reject' });
  const asked = card(draft, 'publish', agent);
  const mine = card(version, 'unpublish');
  expect(db.publications.get(asked.id).status).toBe('expired');
  expect(db.publications.list(true).map(item => item.id)).toEqual([mine.id]);
  await deploy.close();
});

it('renews an approval with the models of today, an earlier check marked as such, and the rights by name', async () => {
  change(`INSERT INTO permissions VALUES('analyst','memory_read','ask');
    INSERT INTO repos(id,remote,default_branch,perimeter,enabled,details) VALUES('own','git@example.com:own.git','main',0,1,'{"workflows":["sample"],"agents":["reviewer"]}')`);
  const deploy = await running();
  const presets = structuredClone(defaultPresets);
  presets.analyst.model = 'fast';
  const later = publicationService(catalog, { validate: fixtures.validate, checked: () => null, profiles: graph => testedProfiles(graph, presets) }, db, vi.fn());
  change(`INSERT INTO permissions VALUES('analyst','memory_search','deny'); INSERT INTO permissions VALUES('peer:docs:domain','*','allow');
    UPDATE permissions SET policy='allow' WHERE target='memory_read';
    UPDATE repos SET perimeter=1,details='{"workflows":["sample"],"agents":["reviewer","analyst"]}';`);
  later.renew(id);
  const { content } = db.publications.list(true)[0]!;
  expect(content.report?.testId).toBe(report.testId);
  expect(content.earlier).toBe(true);
  expect(content.profiles).toEqual([expect.objectContaining({ id: 'analyst', model: 'fast' })]);
  expect(content.changes).toEqual([
    'Настройки доступа, которыми пользуется процесс, изменились. Сам процесс прежний.',
    'Аналитик · memory_read: было «спрашивать», стало «разрешено»',
    'Аналитик · memory_search: было «по умолчанию», стало «запрещено»',
    'Изменились ограничения на серверы MCP целиком',
    'Репозиторий own: код не покидает периметр',
    'Репозиторий own · агенты: Аналитик',
  ]);
  await deploy.close();
});

it('shows the project and the repositories of the process', () => {
  change(`INSERT INTO repos(id,remote,default_branch,perimeter,enabled,details) VALUES('own','git@example.com:own.git','main',0,1,'{"workflows":["sample"],"agents":[]}');
    INSERT INTO repos(id,remote,default_branch,perimeter,enabled,details) VALUES('other','git@example.com:other.git','main',0,1,'{"workflows":["another"],"agents":[]}')`);
  expect(db.publications.get(pending().id).content).toMatchObject({ project: 'billing-api', repositories: ['own'] });
});

it('counts a role of a linked repository only when the version uses it', async () => {
  change(`INSERT INTO repos(id,remote,default_branch,perimeter,enabled,details) VALUES('own','git@example.com:own.git','main',0,1,'{"workflows":["sample"],"agents":["reviewer"]}')`);
  const deploy = await running();
  change(`UPDATE repos SET details='{"workflows":["sample"],"agents":["developer","reviewer"]}'`);
  expect(deploy.state(id)).toBe('ready');
  change(`UPDATE repos SET details='{"workflows":["sample"],"agents":["reviewer","analyst"]}'`);
  expect(deploy.blocked(id)).toBe('rights');
  await deploy.close();
});

it('never publishes text nobody can see, also of a version an earlier release saved', () => {
  const hidden = { ...graph, nodes: graph.nodes.map(node => node.type === 'agent' ? { ...node, parameters: { ...node.parameters, prompt: 'Сводка\u200b' } } : node) };
  expect(() => catalog.save({ graph: hidden, expected: version })).toThrow();
  catalog.files.write(hidden, true, catalog.files.draftHash(id)!);
  const opened = catalog.get(id).draft!;
  expect(opened.graph.nodes[1]!.parameters).toMatchObject({ prompt: 'Сводка\u200b' });
  version = revisionOf(opened);
  report = { ...report, version, testId: randomUUID() };
  db.graphs.recordTest(report);
  expect(request).toThrow('Hidden text');
});

it('keeps a request until the account is known after a start', () => {
  const command = pending();
  let owner = '';
  // Without the account the profile of the agent, and with it the check, cannot be confirmed.
  const starting = publicationService(catalog, { validate: fixtures.validate, profiles,
    checked: input => owner ? db.graphs.tested(input.id, input.version) : null }, db, vi.fn(), () => owner || undefined);
  starting.refresh();
  expect(starting.list()).toEqual([]);
  expect(db.publications.get(command.id).status).toBe('pending');
  owner = 'a'.repeat(64);
  expect(starting.list().map(card => [card.id, card.status])).toEqual([[command.id, 'pending']]);
  expect(starting.decide(command).status).toBe('approved');
});

it('names all a wait reads as facts of the card, and asks another account again', async () => {
  let owner: string | undefined = 'a'.repeat(64);
  service = publicationService(catalog, { validate: fixtures.validate, checked: input => db.graphs.tested(input.id, input.version), profiles }, db, vi.fn(), () => owner);
  const next = structuredClone(graph), wait = { subject: { kind: 'page' as const, url: 'https://portal.example.ru/plan?week=2', login: true },
    rule: { kind: 'contains' as const, text: 'Готово' }, everyMinutes: 15, timeoutMinutes: 60 };
  next.nodes.splice(2, 0, { id: 'page', name: 'Проверка', type: 'wait', position: [225, 0], parameters: wait });
  next.connections = connectSteps(next.nodes);
  version = revisionOf(catalog.save({ graph: next, expected: version }));
  report = { ...report, testId: randomUUID(), version, steps: next.nodes.map(node => node.id) };
  const command = pending(), { content } = db.publications.get(command.id);
  expect(content).toMatchObject({ wait, account: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(JSON.stringify(content)).not.toContain(owner);
  expect(service.decide(command).status).toBe('approved');
  const { api, create } = setupEngine(), deploy = create(() => owner);
  await deploy.connect(api);
  expect(deploy.state(id)).toBe('ready');
  owner = undefined;
  expect(deploy.blocked(id)).toBe('unavailable');
  owner = 'b'.repeat(64);
  expect(deploy.blocked(id)).toBe('decision');
  expect(() => deploy.enqueue(id, version)).toThrow();
  service.renew(id);
  const [asked] = db.publications.list(true);
  expect(service.decide({ id: asked!.id, version: asked!.version, digest: asked!.digest, decision: 'approve' }).status).toBe('approved');
  await deploy.apply(id);
  expect(deploy.state(id)).toBe('ready');
  await deploy.close();
});

it('starts a process stopped at the start of the application once its settings fit again', async () => {
  service.decide(pending());
  const { api, create, queue } = setupEngine();
  const first = create();
  await first.connect(api);
  await first.close();
  change("INSERT INTO permissions VALUES('analyst','memory_search','deny')");
  const deploy = create();
  await deploy.connect(api);
  expect(deploy.blocked(id)).toBe('rights');
  await deploy.reconsider();
  expect(deploy.state(id)).toBe('blocked');
  queue.attach.mockClear();
  change('DELETE FROM permissions');
  await deploy.reconsider();
  expect(deploy.state(id)).toBe('ready');
  expect(queue.attach).toHaveBeenCalledOnce();
  await deploy.close();
});

it('names a changed file as the reason and refuses an outdated version as a conflict', async () => {
  service.decide(pending());
  const { api, create } = setupEngine();
  const deploy = create();
  await deploy.connect(api);
  expect(deploy.blocked(id)).toBeUndefined();
  catalog.files.write({ ...graph, name: 'Подмена' }, false, version.digest);
  expect(deploy.blocked(id)).toBe('file');
  await deploy.close();
  expect(deploy.blocked(id)).toBeUndefined();
  catalog.files.write(graph, false, catalog.files.read(id, false)!.digest);
  expect(() => service.request({ id, version: { ...version, revision: 9 }, action: 'publish' })).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
});

it('separates rejection, deactivation and archival from editing an unpublished revision', () => {
  const decision = pending();
  expect(service.decide({ ...decision, decision: 'reject' }).status).toBe('rejected');
  expect(catalog.get(id).draft?.graph).toEqual(graph);
  expect(() => service.request({ id, version, action: 'archive' })).toThrow();
  catalog.files.write(graph, false, null);
  db.graphs.apply(id, version, 'active');
  const request = service.request({ id, version, action: 'unpublish' });
  const other = service.request({ id, version, action: 'archive' });
  expect(db.publications.get(request.id).status).toBe('expired');
  expect(db.publications.get(other.id).content.previous?.status).toBe('active');
  expect(db.graphs.applied(id)?.status).toBe('active');
});


function setupEngine() {
  const copies = new Map<string, { id: string; name: string; active: boolean }>();
  const limit = { max: 0, fail: '', hook: () => {} };
  const queue = { attach: vi.fn(), detach: vi.fn(), enqueue: vi.fn() };
  const api = {
    port: 2314, resume: async () => {}, webhook: async () => {},
    async request(method: string, path: string, value?: unknown) {
      const [, engineId, action] = path.split('/');
      if (method === 'GET' && path.startsWith('workflows?')) return { data: [...copies.values()].filter(c => c.active) };
      if (!engineId) {
        const copy = { id: 'engine' + copies.size, name: (value as { name: string }).name, active: false };
        copies.set(copy.id, copy);
        if (limit.fail === 'import') throw new Error('Failed after import');
        return { ...copy };
      }
      const copy = copies.get(engineId)!;
      if (action === 'activate') {
        if (limit.fail === 'delayed') throw new Error('Confirmation pending');
        copy.active = true;
        limit.max = Math.max(limit.max, [...copies.values()].filter(n => n.active).length);
        limit.hook();
        if (limit.fail === 'activate') throw new Error('Unknown response');
      }
      if (action === 'deactivate') copy.active = false;
      return { ...copy };
    },
  };
  function create(owner?: () => string | undefined) {
    return workflowDeployments(db, catalog, {
      validate: fixtures.validate, checked: input => db.graphs.tested(input.id, input.version),
    }, queue, vi.fn(), undefined, undefined, owner);
  }
  return { api, queue, create, limit, copies };
}

it.each(['import', 'activate', 'index'])('reconciles after a failed %s without duplicate active routes', async point => {
  const command = pending();
  service.decide(command);
  const { api, queue, create, limit, copies } = setupEngine();
  const deploy = create();
  limit.fail = point;
  if (point === 'index') vi.spyOn(db.graphs, 'apply').mockImplementationOnce(() => { throw new Error('Database'); });
  await deploy.connect(api);
  expect(deploy.state(id)).toBe('failed');
  expect(queue.attach).not.toHaveBeenCalled();
  expect(() => deploy.enqueue(id, version)).toThrow();
  expect(catalog.files.read(id, false)?.digest).toBe(version.digest);
  expect(db.graphs.applied(id)).toBeNull();
  await deploy.close();
  limit.fail = '';
  const fresh = create();
  await fresh.connect(api);
  expect(fresh.state(id)).toBe('ready');
  expect([...copies.values()].filter(copy => copy.active)).toHaveLength(1);
  expect(limit.max).toBe(1);
  expect(db.publications.latest(id)?.stage).toBe('applied');
  expect(queue.attach).toHaveBeenCalledExactlyOnceWith(api, expect.objectContaining({ version }));
  fresh.enqueue(id, version);
  expect(queue.enqueue).toHaveBeenCalledExactlyOnceWith(id, expect.objectContaining({ project: 'billing-api' }), 0, version, undefined);
  await fresh.close();
});

it('blocks changes made after approval and while activation is in flight', async () => {
  const command = pending();
  service.decide(command);
  const { api, queue, create, limit, copies } = setupEngine();
  limit.hook = () => { change("INSERT INTO permissions VALUES('analyst','memory_search','deny')"); };
  const deploy = create();
  await deploy.connect(api);
  expect(deploy.state(id)).toBe('blocked');
  expect(db.graphs.applied(id)).toBeNull();
  expect(catalog.files.read(id, false)).toBeUndefined();
  expect([...copies.values()].every(item => !item.active)).toBe(true);
  expect(queue.attach).not.toHaveBeenCalled();
  await deploy.close();
});

it('disallows a new launch after external replacement of an active file', async () => {
  const command = pending();
  service.decide(command);
  const { api, create, queue } = setupEngine();
  const deploy = create();
  await deploy.connect(api);
  expect(deploy.state(id)).toBe('ready');
  catalog.files.write({ ...graph, name: 'Не утверждено' }, false, version.digest);
  expect(() => deploy.enqueue(id, version)).toThrow();
  expect(queue.enqueue).not.toHaveBeenCalled();
  await deploy.close();
});

it('restoring and retesting a former graph requires a new approval', async () => {
  service.decide(pending());
  const { api, create, limit } = setupEngine();
  const deploy = create();
  await deploy.connect(api);
  const other = revisionOf(catalog.save({ graph: { ...graph, name: 'Другая сводка' }, expected: version }));
  function approve(target: GraphRevision) {
    db.graphs.recordTest({ ...report, version: target, testId: randomUUID() });
    const { id: card } = service.request({ id, version: target, action: 'publish' });
    const { version: v, digest } = db.publications.get(card);
    service.decide({ id: card, version: v, digest, decision: 'approve' });
  }
  approve(other);
  await deploy.apply(id);
  expect(catalog.get(id).published?.revision).toBe(2);
  const restored = revisionOf(catalog.restore({ id, revision: 1, expected: other }));
  expect(restored.digest).toBe(version.digest);
  expect(() => service.request({ id, version: restored, action: 'publish' })).toThrow('Fresh test');
  expect(catalog.get(id).published?.revision).toBe(2);
  approve(restored);
  await deploy.apply(id);
  expect(catalog.get(id).published).toMatchObject({ revision: 3, graph });
  expect(limit.max).toBe(1);
  await deploy.close();
});


it('waits for an ambiguous prior activation before allowing a second trigger', async () => {
  service.decide(pending());
  const { api, create, copies, limit, queue } = setupEngine();
  const deploy = create();
  limit.fail = 'delayed';
  await deploy.connect(api);
  limit.fail = '';
  const restart = vi.fn();
  await deploy.retry(id, restart);
  expect(restart).toHaveBeenCalledTimes(1);
  expect(copies.size).toBe(1);
  expect(queue.attach).not.toHaveBeenCalled();
  copies.get('engine0')!.active = true;
  await deploy.apply(id);
  expect(copies.get('engine0')?.active).toBe(false);
  expect(deploy.state(id)).toBe('ready');
  expect(limit.max).toBe(1);
  await deploy.close();
});

it('rechecks current permissions at launch and before restoring a previously active workflow', async () => {
  service.decide(pending());
  const { api, create, copies, queue } = setupEngine();
  const deploy = create();
  await deploy.connect(api);
  change("INSERT INTO permissions VALUES('analyst','memory_search','deny')");
  expect(deploy.state(id)).toBe('blocked');
  expect(() => deploy.enqueue(id, version)).toThrow();
  expect(queue.enqueue).not.toHaveBeenCalled();
  await deploy.close();
  const restarted = create();
  await restarted.connect(api);
  expect(restarted.state(id)).toBe('blocked');
  expect([...copies.values()].every(row => !row.active)).toBe(true);
  await restarted.close();
});

it('requires a new receipt after changing the test fixture even with the same graph and rights', async () => {
  const initial = pending();
  service.decide(initial);
  const { api, create } = setupEngine();
  const deploy = create();
  await deploy.connect(api);
  await deploy.close();
  const other = summaryFixture('e'.repeat(64));
  const approvals = publicationService(catalog, {
    profiles, validate: other.validate, checked: input => db.graphs.tested(input.id, input.version),
  }, db, vi.fn());
  expect(() => approvals.request({ id, version, action: 'publish' })).toThrow();
  db.graphs.recordTest({ ...report, fixture: other.fixture, testId: randomUUID() });
  const renewed = approvals.request({ id, version, action: 'publish' });
  expect(renewed.id).not.toBe(initial.id);
  expect(db.publications.get(renewed.id).status).toBe('pending');
});

it('repairs the history if the index survived a cross-WAL interruption', async () => {
  const command = pending();
  service.decide(command);
  const { api, create } = setupEngine();
  catalog.files.write(graph, false, null);
  db.publications.checkpoint(command.id, 'confirmed');
  db.graphs.apply(id, version, 'active');
  change("UPDATE workflow_changes SET status='draft'", true);
  const deploy = create();
  await deploy.connect(api);
  expect(deploy.state(id)).toBe('ready');
  expect(db.graphs.history(id)[0]?.status).toBe('active');
  await deploy.close();
});


it('asks for a new publication after the state was reset, and never starts the process by itself', async () => {
  service.decide(pending());
  const { api, create } = setupEngine(), first = create();
  await first.connect(api);
  expect(first.state(id)).toBe('ready');
  await first.close();
  db.close();
  for (const name of ['runtime.db', 'runtime.db-wal', 'runtime.db-shm']) rmSync(join(home, 'state', name), { force: true });
  db = await openStorage(home, { migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations'), mode: 'replay' });
  catalog = workflowCatalog(home, db.graphs, createRedactor());
  const deploy = create();
  await deploy.connect(api);
  expect(db.graphs.applied(id)?.status).toBe('active');
  expect(deploy.state(id)).toBe('blocked');
  expect(() => deploy.enqueue(id, version)).toThrow('Workflow unavailable');
});

it('retains the first applied timestamp through a crash before schedule sync', async () => {
  const trigger = { kind: 'schedule' as const, cron: '0 9 * * 1-5', timeZone: 'UTC', catchUp: true };
  version = revisionOf(catalog.save({ graph: { ...graph, trigger }, expected: version }));
  report = { ...report, version };
  const card = service.decide(pending());
  const { api, create } = setupEngine();
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-18T08:59:00Z'));
  const deploy = create();
  try {
    vi.spyOn(db.schedules, 'sync').mockImplementationOnce(() => { throw new Error('Interrupted sync'); });
    await deploy.connect(api);
    expect(db.publications.latest(id)?.stage).toBe('applied');
    expect(db.schedules.list()).toEqual([]);
    now.mockReturnValue(Date.parse('2026-12-18T09:10:00Z'));
    await deploy.retry(id, vi.fn());
    expect(db.schedules.get(id)).toMatchObject({ activation: card.id, nextAt: Date.parse('2026-12-18T09:00:00Z') });
    expect(deploy.state(id)).toBe('ready');
  } finally { now.mockRestore(); await deploy.close(); }
});

it('retires a historical schedule with extra spaces even though it cannot be activated again', async () => {
  const trigger = { kind: 'schedule' as const, cron: '0  9 * * 1-5', timeZone: 'UTC', catchUp: true };
  const previous = { ...graph, trigger };
  const version = revisionOf(catalog.save({ graph: previous, expected: revisionOf(catalog.get(id).draft!) }));
  catalog.files.write(previous, false, null);
  db.graphs.apply(id, version, 'active');
  const request = service.request({ id, version, action: 'unpublish' });
  const card = db.publications.get(request.id);
  service.decide({ id: card.id, digest: card.digest, version: card.version, decision: 'approve' });
  const { api, create } = setupEngine();
  const deploy = create();
  try {
    await deploy.connect(api);
    expect(deploy.state(id)).toBe('inactive');
    expect(db.schedules.list()).toHaveLength(0);
  } finally { await deploy.close(); }
});

// S8-03: an old process of the removed channels must neither start nor stop the others from starting.
it('leaves a published conversation process blocked and still starts the ordinary one', async () => {
  const old = oldConversation();
  const revision = { revision: 1, digest: graphDigest(old) };
  db.graphs.remember({ ...revision, graph: old }, { by: 'user', tool: 'edit' }, () => catalog.files.write(old, false, null));
  // The decision of that time: published, applied, and started by a new letter.
  const graphReport = { ...report, id: old.id, version: revision, channel: 'mail', steps: old.nodes.map(node => node.id) };
  const actor = { by: 'user' as const, tool: 'edit' };
  const past = db.publications.create({ kind: 'publication', action: 'publish', workflowId: old.id, name: old.name, project: old.project,
    trigger: old.trigger, version: revision, previous: null, draft: revision, rights: db.publications.rights(old.id), commGrant: 'c'.repeat(64),
    author: actor, requester: actor, report: graphReport, changes: [], channels: ['mail'], repositories: [], addresses: [], connections: ['work-mail'], codeNodes: [], agents: [] });
  db.publications.decide({ id: past.id, version: past.version, digest: past.digest, decision: 'approve' }, past.content);
  db.publications.checkpoint(past.id, 'applied', 'engine-old');
  db.graphs.apply(old.id, revision, 'active');
  service.decide(pending());
  const { api, queue, create, copies } = setupEngine();
  const deploy = create();
  try {
    await deploy.connect(api);
    expect([deploy.state(old.id), deploy.state(id)]).toEqual(['blocked', 'ready']);
    expect([...copies.values()].filter(copy => copy.active)).toHaveLength(1);
    expect(queue.attach).toHaveBeenCalledOnce();
    expect(() => deploy.enqueue(old.id, revision)).toThrow('Workflow unavailable');
    expect(() => service.request({ id: old.id, version: revision, action: 'publish' })).toThrow();
    const card = db.publications.get(service.request({ id: old.id, version: revision, action: 'archive' }).id);
    expect(service.decide({ id: card.id, version: card.version, digest: card.digest, decision: 'approve' }).status).toBe('approved');
    await deploy.apply(old.id);
    expect(db.graphs.applied(old.id)?.status).toBe('archived');
  } finally { await deploy.close(); }
});

it('sends an approved team workflow to the team core only after the inbox decision, never to the local sidecar', async () => {
  const { openTeamStore } = await import('@flow/db');
  const { publications } = await import('@flow/team-server');
  const teamGraph = { ...graph, deployment: 'team' as const };
  version = revisionOf(catalog.save({ graph: teamGraph, expected: version }));
  report = { ...report, version, testId: randomUUID() };
  const serverHome = mkdtempSync(join(tmpdir(), 'flow-team-core-'));
  mkdirSync(join(serverHome, 'state'));
  const store = openTeamStore(join(serverHome, 'state', 'team.db'), { migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations/team') });
  try {
    const { device } = store.enroll(store.issueCode({ id: randomUUID(), name: 'Анна' }, 24), 'MacBook')!;
    // The decision names the server this desktop is enrolled with (S5-14).
    const enrolled = { id: device.id, server: store.server, credential: '${secret:team-device}' };
    db.team.set({ mode: 'team', server: 'https://127.0.0.1:8788/', device: enrolled }, 'team.enrolled');
    const installed: number[] = [];
    const server = publications({ store, home: serverHome, engine: {
      install: async input => { installed.push(input.revision); return { id: 'n' + input.revision, path: 'p', name: input.graph.id }; },
      active: async () => true, activate: async () => {}, clear: async () => {},
    } });
    const publish = vi.fn((input: Parameters<typeof server.publish>[1]) => server.publish(device, input));
    const current = async (workflow: string) => {
      const found = server.status(device, workflow);
      return found?.applied ? { version: found.applied, status: found.status } : null;
    };
    const { api, queue, copies } = setupEngine();
    const tests = { validate: fixtures.validate, checked: (input: { id: string; version: GraphRevision }) => db.graphs.tested(input.id, input.version) };

    const offline = workflowDeployments(db, catalog, tests, queue, vi.fn(), () => undefined);
    await offline.connect(api);
    service.decide(pending());
    await offline.apply(id);
    expect(offline.state(id)).toBe('offline');
    expect(store.publication(id)).toBeUndefined();
    await offline.close();

    const deploy = workflowDeployments(db, catalog, tests, queue, vi.fn(), () => ({ publish, current }));
    await deploy.connect(api);
    expect(publish).toHaveBeenCalledOnce();
    expect(publish.mock.calls[0]![0]).toMatchObject({ action: 'publish', previous: null, version: { revision: version.revision, digest: version.digest } });
    expect(store.current(id)).toEqual({ revision: version.revision, digest: version.digest });
    expect(installed).toEqual([version.revision]);
    expect(catalog.files.read(id, false)?.digest).toBe(version.digest);
    expect(db.graphs.applied(id)?.status).toBe('active');
    expect([...copies.values()].some(copy => copy.active)).toBe(false);
    expect(queue.attach).not.toHaveBeenCalled();
    expect(() => deploy.enqueue(id, version)).toThrow('Workflow unavailable');
    await deploy.apply(id);
    expect(installed).toHaveLength(1);

    // Back to solo: the server copy is withdrawn before the sidecar starts the new version.
    const approve = (next: typeof graph) => {
      version = revisionOf(catalog.save({ graph: next, expected: version }));
      report = { ...report, version, testId: randomUUID() };
      service.decide(pending());
    };
    approve({ ...graph, name: 'Сводка соло' });
    const stranded = workflowDeployments(db, catalog, tests, queue, vi.fn(), () => undefined);
    await stranded.connect(api);
    expect(stranded.state(id)).toBe('offline');
    expect([...copies.values()].some(copy => copy.active)).toBe(false);
    await stranded.close();
    await deploy.apply(id);
    expect(server.status(device, id)).toMatchObject({ status: 'inactive', stage: 'applied' });
    expect(deploy.state(id)).toBe('ready');
    expect([...copies.values()].filter(copy => copy.active)).toHaveLength(1);

    // And to the team again: the server's own record names the previous copy.
    approve({ ...graph, name: 'Сводка команды', deployment: 'team' });
    await deploy.apply(id);
    expect(server.status(device, id)).toMatchObject({ status: 'active', version: { revision: version.revision } });
    expect([...copies.values()].some(copy => copy.active)).toBe(false);
    expect(installed).toHaveLength(2);
    expect(installed.at(-1)).toBe(version.revision);
    expect(db.publications.latest(id)?.card.content).toMatchObject({ server: store.server,
      changes: expect.arrayContaining(['Сервер команды · https://127.0.0.1:8788/']) });

    // Enrolled with another server: the approved copy is not sent there, a new decision is needed (S5-14).
    publish.mockClear();
    db.team.set({ mode: 'team', server: 'https://127.0.0.1:9443/', device: { ...enrolled, server: randomUUID() } }, 'team.enrolled');
    deploy.disconnect();
    await deploy.connect(api);
    expect(publish).not.toHaveBeenCalled();
    expect(deploy.state(id)).toBe('blocked');
    // A card waiting for a decision expires when the server changes, and none is made without one.
    db.team.set({ mode: 'team', server: 'https://127.0.0.1:8788/', device: enrolled }, 'team.enrolled');
    version = revisionOf(catalog.save({ graph: { ...graph, name: 'Сводка другого сервера', deployment: 'team' }, expected: version }));
    report = { ...report, version, testId: randomUUID() };
    db.graphs.recordTest(report);
    const waiting = request().id;
    db.team.set({ mode: 'team', server: 'https://127.0.0.1:9443/', device: { ...enrolled, server: randomUUID() } }, 'team.enrolled');
    expect(service.list().find(item => item.id === waiting)?.status).toBe('expired');
    expect(publish).not.toHaveBeenCalled();
    db.team.set({ mode: 'solo', server: null, device: null }, 'team.forgotten');
    expect(() => request()).toThrow('Team server required');
    await deploy.close();
  } finally {
    store.close();
    rmSync(serverHome, { recursive: true, force: true });
  }
});

it('names the same roles and connections as the publication card did before S7-12', () => {
  // The expression describe() used inline before graphReferences took its place.
  function before(graph: WorkflowDocument) {
    return [...isExchangeMail(graph) ? ['okno'] : [],
      ...graph.nodes.flatMap(node => node.type === 'collect' ? [node.parameters.connection] : stepSource(node) ?? [])];
  }
  const waiting = structuredClone(graph);
  waiting.nodes.splice(2, 0, { id: 'response', name: 'Проверка', type: 'wait', position: [450, 0],
    parameters: { source: 'gitlab', target: 'mr-17', timeoutMinutes: 5 } });
  waiting.connections = connectSteps(waiting.nodes);
  const graphs = [graph, waiting, dailyMailGraph('apple'), dailyMailGraph('okno')];
  for (const item of graphs) {
    expect(graphReferences(item).connections).toEqual(before(item));
    expect(graphReferences(item).roles).toEqual(item.nodes.flatMap(node => node.type === 'agent' ? [node.parameters.role] : []));
  }
  expect(graphReferences(dailyMailGraph('okno')).connections).toContain('okno');
  expect(graphReferences(dailyMailGraph('apple')).connections).not.toContain('okno');
});
