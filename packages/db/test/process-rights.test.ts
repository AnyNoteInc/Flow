import { createHash, randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { publicationSnapshot, summaryGraph, type WorkflowDocument } from '@flow/shared';
import { openStorage, type Storage } from '../src/index.js';

const migrationsFolder = join(import.meta.dirname, '../migrations');
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const open = (folder = migrationsFolder) => openStorage(home, { mode: 'live', migrationsFolder: folder });
let home: string, db: Storage | undefined;

/** The profile a release before S8-11 leaves behind. */
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'flow-rights-'));
  for (const name of ['state', 'backups']) mkdirSync(join(home, name));
  const earlier = join(home, 'earlier');
  cpSync(migrationsFolder, earlier, { recursive: true });
  for (const [part, last] of [['runtime', '0038_browser_steps'], ['flow', '0024_local_branches']] as const) {
    const file = join(earlier, part, 'meta/_journal.json');
    const journal = JSON.parse(readFileSync(file, 'utf8')) as { entries: { tag: string }[] };
    journal.entries = journal.entries.slice(0, journal.entries.findIndex(entry => entry.tag === last) + 1);
    writeFileSync(file, JSON.stringify(journal));
  }
  (await open(earlier)).close();
  flow("INSERT INTO permissions VALUES('analyst','memory_search','ask'); INSERT INTO permissions VALUES('domain','jira','allow');" +
    "INSERT INTO connectors(id,kind) VALUES('jira','jira')");
});
afterEach(() => { db?.close(); db = undefined; rmSync(home, { recursive: true, force: true }); });

function file<T>(name: string, action: (raw: Database.Database) => T) {
  const raw = new Database(join(home, name), { fileMustExist: true });
  try { return action(raw); } finally { raw.close(); }
}
const flow = (sql: string) => file('flow.db', raw => raw.exec(sql));
const runtime = <T>(action: (raw: Database.Database) => T) => file('state/runtime.db', action);
/** What the earlier release wrote into a card: the whole state of access, and how often it had changed. */
function former(workflow: string) {
  return file('flow.db', raw => sha(JSON.stringify({
    mode: 'live', epoch: raw.prepare('SELECT epoch FROM access_revision WHERE id=1').pluck().get(),
    policies: raw.prepare('SELECT scope,target,policy FROM permissions ORDER BY scope,target').all(),
    schedules: raw.prepare('SELECT id,cron,time_zone,enabled FROM schedules WHERE workflow_id=? AND activation IS NULL ORDER BY id').all(workflow),
    connections: raw.prepare('SELECT id,kind,secret_ref FROM connectors WHERE comm_owner IS NULL ORDER BY id').all(),
    repos: raw.prepare('SELECT id,remote,default_branch,perimeter FROM repos ORDER BY id').all(),
  })));
}
function approve(graph: WorkflowDocument) {
  const id = randomUUID(), version = { revision: 1, digest: sha(JSON.stringify(graph)) };
  const actor = { by: 'user', tool: 'editor' }, createdAt = '2026-12-20T10:00:00.000Z', at = Date.parse(createdAt);
  const pending = publicationSnapshot.parse({ id, version: 1, createdAt, status: 'pending', content: {
    kind: 'publication', action: 'publish', workflowId: graph.id, name: graph.name, project: graph.project, trigger: graph.trigger, version,
    previous: null, draft: version, rights: former(graph.id), author: actor, requester: actor, changes: [], channels: [], repositories: [],
    addresses: [], connections: [], codeNodes: [], agents: graph.nodes.filter(node => node.type === 'agent'),
    report: { id: graph.id, version, testId: randomUUID(), ok: true, finishedAt: createdAt, executionId: '1', fixture: 'b'.repeat(64),
      steps: graph.nodes.map(node => node.id), sent: 0, events: 3, channel: 'billing', summary: 'Отчёт' },
  } });
  const snapshot = JSON.stringify(pending);
  runtime(raw => {
    raw.prepare(`INSERT INTO workflow_changes(id,mode,workflow_id,revision,status,ts,digest,author,document,summary)
      VALUES (?,'live',?,1,'active',?,?,?,?,'')`).run(randomUUID(), graph.id, at, version.digest, JSON.stringify(actor), JSON.stringify(graph));
    raw.prepare(`INSERT INTO inbox_items(id,mode,workflow_id,title,status,created_at,content,version)
      VALUES (?,'live',?,?,'approved',?,?,2)`).run(id, graph.id, graph.name, at, JSON.stringify(pending.content));
    raw.prepare(`INSERT INTO approvals(id,item_id,decision,ts,actor,snapshot,digest,version)
      VALUES (?,?,'approve',?,'user',?,?,1)`).run(randomUUID(), id, at, snapshot, sha(snapshot));
    raw.prepare("INSERT INTO workflow_deployments(item_id,stage,updated_at) VALUES(?,'applied',?)").run(id, at);
  });
  return id;
}
const graph = summaryGraph('sample', 'billing-api', 'billing');
const holds = (id: string) => db!.publications.latest(id)!.rights === db!.publications.rights(id, 1);
const carried = () => runtime(raw => raw.prepare("SELECT target FROM audit_log WHERE action='publication.carried'").pluck().all());

it('carries over the approvals nothing has changed for, and later changes elsewhere leave them alone', async () => {
  const card = approve(graph);
  db = await open();
  expect(holds('sample')).toBe(true);
  expect(carried()).toEqual([card]);
  db.close();
  flow("INSERT INTO permissions VALUES('browser-site','https://example.com','allow'); DELETE FROM connectors WHERE id='jira'");
  db = await open();
  expect(holds('sample')).toBe(true);
  expect(carried()).toHaveLength(1);
  db.close();
  flow("UPDATE permissions SET policy='deny' WHERE scope='analyst'");
  db = await open();
  expect(holds('sample')).toBe(false);
});

it('carries over an approval of a process with repositories, and the roles it does not use stay out', async () => {
  const roles = (agents: string[]) => "UPDATE repos SET details='" + JSON.stringify({ workflows: ['sample'], agents }) + "'";
  flow("INSERT INTO repos(id,remote,default_branch,perimeter,enabled,details) VALUES('own','git@example.com:own.git','main',1,1,'{}');" + roles(['reviewer', 'analyst']));
  approve(graph);
  db = await open();
  expect(holds('sample')).toBe(true);
  expect(db.publications.latest('sample')!.settings).toEqual(db.publications.settings('sample', 1));
  expect(db.publications.settings('sample', 1).repos).toEqual([expect.objectContaining({ id: 'own', agents: ['analyst'] })]);
  db.close();
  flow(roles(['analyst', 'developer']));
  db = await open();
  expect(holds('sample')).toBe(true);
  db.close();
  flow(roles(['developer']));
  db = await open();
  expect(holds('sample')).toBe(false);
});

it('leaves an approval whose settings had changed before the update without rights for good', async () => {
  approve(graph);
  flow("UPDATE permissions SET policy='allow' WHERE scope='analyst'");
  db = await open();
  expect(holds('sample')).toBe(false);
  expect(carried()).toEqual([]);
  db.close();
  // Back to the former values: the approval was already void in the earlier release.
  flow("UPDATE permissions SET policy='ask' WHERE scope='analyst'");
  db = await open();
  expect(holds('sample')).toBe(false);
});

it('starts and carries over the rest when one card cannot be read', async () => {
  const broken = approve(graph);
  approve({ ...graph, id: 'second' });
  runtime(raw => raw.prepare("UPDATE inbox_items SET content='{\"kind\":\"publication\"}' WHERE id=?").run(broken));
  db = await open();
  expect(holds('second')).toBe(true);
  expect(carried()).toHaveLength(1);
});

it('ties an approval to the rights on servers only when a step names some', async () => {
  const nodes = graph.nodes.map(node => node.type === 'agent' ? { ...node, parameters: { ...node.parameters, servers: ['docs'] } } : node);
  approve(graph);
  approve({ ...graph, id: 'served', nodes });
  (await open()).close();
  const after = async (sql: string) => { flow(sql); db = await open(); const result = [holds('sample'), holds('served')]; db.close(); return result; };
  expect(await after("INSERT INTO permissions VALUES('peer:docs:developer','search','ask')")).toEqual([true, true]);
  expect(await after("INSERT INTO permissions VALUES('peer:docs:analyst','search','ask')")).toEqual([true, false]);
});
