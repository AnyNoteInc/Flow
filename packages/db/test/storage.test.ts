import { settingsDefaults } from '@flow/shared';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openStorage, type Storage } from '../src/index.js';

const sampleTarget = (id: string) => ({
  repository: 'sample/team', branch: 'test/' + id, base: 'release', channel: 'team',
});

const migrationsFolder = join(import.meta.dirname, '..', 'migrations');
let home: string;
let store: Storage | undefined;

function readDb<T>(file: string, fn: (db: Database.Database) => T) {
  const db = new Database(join(home, file), { fileMustExist: true });
  try { return fn(db); } finally { db.close(); }
}
async function start(folder = migrationsFolder) {
  store?.close();
  store = undefined;
  store = await openStorage(home, { migrationsFolder: folder, mode: 'replay', authorizeDelivery(run, target, receipt) {
    if (target.branch !== 'test/' + run.id || (receipt && receipt.stage !== 'push' && receipt.mr.title !== 'Reviewed')) {
      throw new Error('Rejected by adapter');
    }
  } });
  return store;
}
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'flow-db-'));
  mkdirSync(join(home, 'state'));
  mkdirSync(join(home, 'backups'));
});
afterEach(() => {
  store?.close();
  store = undefined;
  rmSync(home, { recursive: true, force: true });
});

it('isolates databases and keeps settings across restart and runtime reset', async () => {
  const first = await start();
  expect(first.getSettings('data')).toEqual(settingsDefaults.data);
  first.setSettings('data', { logLevel: 'debug' });
  first.setSettings('data', { logRetentionDays: 7 });
  expect((await start()).getSettings('data')).toEqual({ ...settingsDefaults.data, logLevel: 'debug', logRetentionDays: 7 });
  for (const name of ['flow.db', 'state/runtime.db']) {
    readDb(name, db => {
      expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").pluck().all();
      expect(names.includes('settings')).toBe(name === 'flow.db');
      expect(names.includes('audit_log')).toBe(name !== 'flow.db');
    });
  }
  store?.close();
  store = undefined;
  unlinkSync(join(home, 'state/runtime.db'));
  expect((await start()).getSettings('data').logRetentionDays).toBe(7);
});

it('takes a usable snapshot of the previous schema before an upgrade', async () => {
  const old = join(home, 'old');
  cpSync(migrationsFolder, old, { recursive: true });
  const path = join(old, 'flow/meta/_journal.json');
  const journal = JSON.parse(readFileSync(path, 'utf8'));
  journal.entries = journal.entries.slice(0, 1);
  writeFileSync(path, JSON.stringify(journal));
  (await start(old)).setSettings('codex', { slots: 3 });
  expect(readdirSync(join(home, 'backups'))).toHaveLength(0);
  expect((await start()).getSettings('codex').slots).toBe(3);
  const copies = readdirSync(join(home, 'backups'));
  expect(copies).toHaveLength(1);
  expect(copies[0]).toMatch(/^before-migration-/);
  readDb('backups/' + copies[0], db => {
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(db.prepare('SELECT value FROM settings').pluck().get()).toBe('{"slots":3}');
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'repos'").get()).toBeUndefined();
  });
  await expect(start(old)).rejects.toThrow('Неизвестная версия');
});

it('copies runtime.db before a runtime migration and keeps only recent migration copies', async () => {
  const old = join(home, 'old');
  cpSync(migrationsFolder, old, { recursive: true });
  const path = join(old, 'runtime/meta/_journal.json');
  const journal = JSON.parse(readFileSync(path, 'utf8'));
  journal.entries = journal.entries.slice(0, -1);
  writeFileSync(path, JSON.stringify(journal));
  await start(old);
  for (const day of ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04'])
    writeFileSync(join(home, 'backups', 'runtime-before-migration-' + day + '-' + '0'.repeat(8) + '-0000-0000-0000-' + day.replace(/-/g, '').padStart(12, '0') + '.db'), 'x');
  await start();
  const copies = readdirSync(join(home, 'backups'));
  const runtime = copies.filter(name => name.startsWith('runtime-before-migration-'));
  expect(runtime).toHaveLength(3);
  expect(copies.filter(name => name.startsWith('before-migration-'))).toHaveLength(1);
  const fresh = runtime.find(name => !name.includes('-0000-0000-0000-'))!;
  readDb('backups/' + fresh, db => expect(db.pragma('integrity_check', { simple: true })).toBe('ok'));
});

it('backs up current WAL data once per day', async () => {
  const db = await start();
  db.setSettings('general', { theme: 'dark' });
  await db.backup();
  await db.backup();
  const files = readdirSync(join(home, 'backups'));
  expect(files).toHaveLength(1);
  readDb('backups/' + files[0], snapshot => {
    expect(snapshot.prepare("SELECT json_extract(value, '$.theme') FROM settings").pluck().get()).toBe('dark');
  });
});

it('allows inserts but blocks audit updates, deletes and replacements', async () => {
  (await start()).setSettings('general', { theme: 'dark' });
  readDb('state/runtime.db', db => {
    const row = db.prepare('SELECT * FROM audit_log').get();
    expect(row).toMatchObject({ id: 1, actor: 'user', action: 'settings.changed', target: 'general', fields: '["theme"]' });
    for (const sql of [
      "UPDATE audit_log SET actor = 'other'",
      'DELETE FROM audit_log',
      "INSERT OR REPLACE INTO audit_log VALUES (1, 0, 'other', 'x', 'y', '[]')",
    ]) expect(() => db.exec(sql)).toThrow(/append-only/);
    expect(db.prepare('SELECT * FROM audit_log').get()).toEqual(row);
  });
});

it('rejects invalid groups and rolls a change back if the audit insert fails', async () => {
  const db = await start();
  expect(() => db.setSettings('general', { slots: 2 } as never)).toThrow();
  expect(() => db.setSettings('data', { logLevel: 'info', logRetentionDays: undefined })).toThrow();
  readDb('state/runtime.db', db => {
    db.exec("CREATE TRIGGER fail BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'unwritable'); END;");
  });
  expect(() => db.setSettings('codex', { slots: 3 })).toThrow();
  expect(db.getSettings('codex').slots).toBe(1);
  expect(readDb('flow.db', db => db.prepare('SELECT count(*) FROM settings').pluck().get())).toBe(0);
});

it('refuses to follow a substituted database path', async () => {
  const target = join(home, 'target');
  writeFileSync(target, 'unchanged');
  symlinkSync(target, join(home, 'flow.db'));
  await expect(start()).rejects.toThrow(/Небезопасный/);
  expect(readFileSync(target, 'utf8')).toBe('unchanged');
});

it('rejects a symlink in place of a daily backup', async () => {
  const db = await start();
  const name = 'flow-' + new Date().toISOString().slice(0, 10) + '.db';
  symlinkSync(join(home, 'flow.db'), join(home, 'backups', name));
  await expect(db.backup()).rejects.toThrow(/Небезопасный/);
});

it('stops the migration when the backup folder is unavailable', async () => {
  const old = join(home, 'old');
  cpSync(migrationsFolder, old, { recursive: true });
  const path = join(old, 'flow/meta/_journal.json');
  const journal = JSON.parse(readFileSync(path, 'utf8'));
  journal.entries = journal.entries.slice(0, 1);
  writeFileSync(path, JSON.stringify(journal));
  await start(old);
  rmSync(join(home, 'backups'), { recursive: true });
  symlinkSync(join(home, 'state'), join(home, 'backups'), 'dir');
  await expect(start()).rejects.toThrow(/Недоступна/);
  expect(readDb('flow.db', db => db.prepare("SELECT name FROM sqlite_master WHERE name = 'repos'").get())).toBeUndefined();
});

it('upgrades the old external-context flag without relaxing IPC or losing the user threshold', async () => {
  const db = await start();
  db.setSettings('memory', { memoryMinRemaining: 50, memoryEnabled: false });
  readDb('flow.db', file => {
    file.prepare("UPDATE settings SET value = json_set(value, '$.memoryDisableOnExternalContext', json('false')) WHERE name = 'memory'").run();
  });
  const updated = await start();
  expect(updated.getSettings('memory')).toEqual({
    memoryEnabled: false, memoryMinRemaining: 50, memoryDisableOnExternalContext: true,
  });
  expect(() => updated.setSettings('memory', { memoryDisableOnExternalContext: false as never })).toThrow();
});

it('separates replay from other modes on claim, restart and cancellation', async () => {
  const { runs } = await start();
  const event = { source: 'manual' as const, key: '1', project: 'test', title: 'Sample', time: new Date().toISOString() };
  const { run } = runs.enqueue('engine-check', event);
  readDb('state/runtime.db', db => db.prepare("UPDATE runs SET mode='live' WHERE id=?").run(run.id));
  expect(runs.claim(1, ['engine-check'])).toBeUndefined();
  expect(() => runs.finish(run.id, 'cancelled')).toThrow('Unknown run');
  expect(runs.list()).toEqual([]);
  readDb('state/runtime.db', db => db.prepare("UPDATE runs SET status='waiting' WHERE id=?").run(run.id));
  expect((await start()).runs.stranded()).toEqual([]);
  readDb('state/runtime.db', db => expect(db.prepare('SELECT status FROM runs').pluck().get()).toBe('waiting'));
});

it('persists a replay cursor across restarts and refuses a stale acknowledgement', async () => {
  const first = (await start()).sentry;
  expect(first.read()).toBeNull();
  expect(() => first.save(null, 'untrustedCursor')).toThrow();
  first.save(null, 'sample:241');
  const second = (await start()).sentry;
  expect(second.read()).toBe('sample:241');
  second.save('sample:241', 'sample:242');
  expect(() => second.save('sample:241', 'sample:240')).toThrow('Cursor changed');
  expect(second.read()).toBe('sample:242');
});

async function approval(issue = 'PAY-1') {
  const { runs, inbox, deliveries } = await start();
  const event = {
    source: 'sentry' as const, key: 'demo:' + issue, project: 'billing', title: 'Sample', time: new Date().toISOString(),
    issue: { type: 'issue.created' as const, externalId: '1', shortId: 'PAY-1',
      fingerprint: 'a'.repeat(64), link: 'https://sentry.invalid/issues/1/' },
  };
  const { run } = runs.enqueue('sentry-fix', event);
  runs.claim(1, ['sentry-fix']);
  runs.begin(run.id, 'approval');
  const content = {
    kind: 'change' as const, project: 'billing', target: sampleTarget(run.id), issue, round: 1, diff: '+ sample', report: 'Fixed',
    review: 'Approved', tests: ['Sample test'], verification: { mode: 'skipped' as const, message: 'Skipped', screenshots: [] },
    draft: 'Draft',
  };
  const card = inbox.create(run.id, content);
  expect(inbox.list({ runId: run.id })).toEqual([]);
  expect(() => inbox.decide({ id: card.id, decision: 'approve', version: 1, digest: card.digest })).toThrow();
  expect(() => inbox.create(run.id, content)).toThrow();
  runs.wait(run.id);
  return { inbox, card, runs, run, deliveries };
}

it('records exactly the reviewed version and preserves an immutable, content-free audit', async () => {
  const { inbox, card } = await approval();
  const id = card.id;
  expect(inbox.list({ status: 'pending' })).toEqual([card]);
  expect(() => inbox.latest(card.runId)).toThrow('Decision required');
  const updated = inbox.decide({ id, version: 1, digest: card.digest, decision: 'edit', patch: 'My revised answer' });
  expect(() => inbox.decide({ id, version: 1, digest: card.digest, decision: 'approve' })).toThrow('Stale approval');
  inbox.decide({ id, version: 2, digest: updated.digest, decision: 'approve' });
  expect(() => inbox.decide({ id, version: 2, digest: updated.digest, decision: 'reject' })).toThrow('Stale approval');
  const result = inbox.latest(card.runId);
  expect(result).toMatchObject({ choice: 'approved', content: { draft: 'My revised answer' } });
  readDb('state/runtime.db', db => {
    const audit = db.prepare('SELECT actor,action,target,fields FROM audit_log ORDER BY id').all();
    expect(audit).toHaveLength(2);
    const { digest: changed, ...snapshot } = updated;
    expect(changed).not.toBe(card.digest);
    const edit = db.prepare("SELECT snapshot,digest,version FROM approvals WHERE decision='edit'").get();
    expect(edit).toEqual({ version: 1, snapshot: JSON.stringify(snapshot), digest: changed });
    expect(audit[0]).toMatchObject({ action: 'inbox.edit', target: id,
      fields: JSON.stringify([card.runId, '1', card.digest, changed]) });
    expect(audit[1]).toMatchObject({ actor: 'user', action: 'inbox.approve', target: id });
    expect(JSON.stringify(audit)).not.toContain('My revised answer');
    expect(JSON.stringify(audit)).toContain(result.digest);
    expect(() => db.exec('DELETE FROM approvals')).toThrow('append-only');
    expect(() => db.exec("UPDATE approvals SET actor='someone-else'")).toThrow('append-only');
    db.prepare("UPDATE inbox_items SET title='Changed' WHERE id=?").run(id);
  });
  expect(() => inbox.latest(card.runId)).toThrow('Approval mismatch');
});

it('gives a person their own cards however many belong to others', async () => {
  const { inbox, card } = await approval();
  const [owner, other] = ['a'.repeat(64), 'b'.repeat(64)];
  readDb('state/runtime.db', db => {
    db.prepare('UPDATE inbox_items SET review_owner=?,status=? WHERE id=?').run(owner, 'approved', card.id);
    const copy = db.prepare(`INSERT INTO inbox_items (id,run_id,title,status,created_at,content,review_owner)
      SELECT ?,run_id,title,status,created_at,content,? FROM inbox_items WHERE id=?`);
    for (let index = 0; index < 120; index++) copy.run(crypto.randomUUID(), other, card.id);
  });
  expect(inbox.list().map(item => item.id)).not.toContain(card.id);
  expect(inbox.list(undefined, { owner }).map(item => item.id)).toEqual([card.id]);
  expect(inbox.list(undefined, { owner: other })).toHaveLength(100);
  expect(inbox.list(undefined, {})).toEqual([]);
});

it('invalidates open cards on interruption and rejects answers outside their run', async () => {
  const { runs, run, inbox, card } = await approval();
  runs.finish(run.id, 'interrupted');
  expect(inbox.list({ status: 'pending' })).toHaveLength(0);
  expect(inbox.expire(run.id)[0]?.status).toBe('expired');
  expect(() => inbox.decide({ id: card.id, version: 1, digest: card.digest, decision: 'approve' })).toThrow('Stale approval');
  expect(() => inbox.latest(run.id)).toThrow('Decision required');
});

it('binds a decision to the exact displayed snapshot even if its version is tampered with', async () => {
  const { inbox, card } = await approval();
  const [shown] = inbox.list();
  readDb('state/runtime.db', db => {
    db.prepare("UPDATE inbox_items SET content=json_set(content,'$.draft','modified') WHERE id=?").run(card.id);
  });
  expect(() => inbox.decide({ id: card.id, version: shown!.version, digest: shown!.digest, decision: 'approve' }))
    .toThrow('Stale approval');
  readDb('state/runtime.db', db => expect(db.prepare('SELECT count(*) FROM approvals').pluck().get()).toBe(0));
});


it('rolls back the decision and its audit record if the queue cannot resume', async () => {
  const { inbox, card, runs, run } = await approval();
  readDb('state/runtime.db', db => db.exec(`CREATE TRIGGER prevent_resume BEFORE UPDATE OF status ON runs
    WHEN NEW.status='queued' BEGIN SELECT RAISE(ABORT, 'resume failed'); END`));
  const command = { id: card.id, version: 1, digest: card.digest, decision: 'approve' as const };
  expect(() => inbox.decideAndResume(command)).toThrow('resume failed');
  expect(inbox.get(card.id)).toEqual(card);
  expect(runs.get(run.id).status).toBe('waiting');
  readDb('state/runtime.db', db => {
    expect(db.prepare('SELECT count(*) FROM approvals').pluck().get()).toBe(0);
    expect(db.prepare('SELECT count(*) FROM audit_log').pluck().get()).toBe(0);
    db.exec('DROP TRIGGER prevent_resume');
  });
  expect(inbox.decideAndResume(command).status).toBe('completed');
  expect(runs.get(run.id).status).toBe('queued');
  expect(inbox.latest(run.id).choice).toBe('approved');
});


it('keeps permission to view one test window separate from approval of the change', async () => {
  const { runs, inbox } = await start();
  const event = { source: 'sentry' as const, key: 'demo', project: 'billing', title: 'Sample', time: new Date().toISOString() };
  const { run } = runs.enqueue('sentry-fix', event);
  runs.claim(1, ['sentry-fix']);
  runs.begin(run.id, 'permission');
  const thread = crypto.randomUUID();
  const card = inbox.create(run.id, { kind: 'computer', action: 'Replay', threadId: thread });
  expect(inbox.list()).toHaveLength(0);
  runs.wait(run.id);
  const base = { id: card.id, version: 1, digest: card.digest };
  expect(() => inbox.decideAndResume({ ...base, decision: 'return', patch: 'Change' })).toThrow();
  expect(() => inbox.decide({ ...base, decision: 'edit', patch: 'Change' })).toThrow();
  expect(() => inbox.granted(run.id, card.id, thread, card.digest)).toThrow();
  inbox.decideAndResume({ ...base, decision: 'approve' });
  expect(inbox.granted(run.id, card.id, thread, card.digest)).toBe(true);
  expect(() => inbox.granted(run.id, card.id, thread, '0'.repeat(64))).toThrow('Changed permission');
  expect(() => inbox.granted(run.id, card.id, crypto.randomUUID(), card.digest)).toThrow();
  expect(() => inbox.granted(crypto.randomUUID(), card.id, thread, card.digest)).toThrow();
  expect(() => inbox.latest(run.id)).toThrow('Decision required');
});

it('requires an explicit decision, the right issue and active step before recording an effect', async () => {
  let called = 0;
  const denied = () => { called++; throw new Error('Unexpected action'); };
  for (const issue of ['PAY-ABC', 'PAY-2', 'PAY-1']) {
    const { deliveries, inbox, card, run, runs } = await approval(issue);
    const { id, digest, version } = card;
    expect(() => deliveries.once(run.id, digest, 'push', denied)).toThrow();
    inbox.decideAndResume({ id, digest, version, decision: issue === 'PAY-1' ? 'reject' : 'approve' });
    runs.claim(1, ['sentry-fix']);
    runs.begin(run.id, 'publish');
    expect(() => deliveries.approved(run.id)).toThrow();
    expect(() => deliveries.once(run.id, digest, 'push', denied)).toThrow();
    expect(deliveries.read(run.id)).toBeUndefined();
    runs.finish(run.id, 'failed');
    expect(deliveries.drafts()).toEqual([]);
  }
  expect(called).toBe(0);
});

it('commits a single receipt and audit per run and step, surviving failed retries and reopen', async () => {
  const { deliveries, inbox, card, run, runs } = await approval();
  const { id, digest, version, runId } = card;
  const branch = { mode: 'replay' as const, commit: 'd'.repeat(40), target: sampleTarget(runId) };
  const pushed = { ...branch, stage: 'push' as const };
  const mr = { iid: 1, title: 'Reviewed', url: 'https://gitlab.invalid/sample/team/-/merge_requests/1' };
  const opened = { ...branch, stage: 'mr' as const, mr };
  const draft = { ...opened, stage: 'draft' as const, text: 'Draft\n\n' + mr.url };
  const count = { push: 0, mr: 0, draft: 0 };
  const push = () => { count.push++; return pushed; };
  const open = () => { count.mr++; return opened; };
  const prepare = () => { count.draft++; return draft; };
  inbox.decideAndResume({ id, digest, version, decision: 'approve' });
  runs.claim(1, ['sentry-fix']);
  expect(() => deliveries.once(run.id, digest, 'push', push)).toThrow();
  const publish = runs.begin(run.id, 'publish');
  expect(() => deliveries.once(runId, 'f'.repeat(64), 'push', push)).toThrow();
  expect(() => deliveries.once(runId, digest, 'mr', open)).toThrow();
  expect(deliveries.once(runId, digest, 'push', push)).toEqual(pushed);
  expect(() => deliveries.once(runId, digest, 'mr', () => { throw new Error('No reply'); })).toThrow('No reply');
  expect(() => deliveries.once(runId, digest, 'mr', () => ({ ...opened, mr: { ...mr, title: 'Wrong' } }))).toThrow();
  expect(deliveries.read(runId)).toEqual(pushed);
  for (let retry = 0; retry < 3; retry++) {
    expect(deliveries.once(runId, digest, 'push', push)).toEqual(pushed);
    expect(deliveries.once(runId, digest, 'mr', open)).toEqual(opened);
  }
  expect(() => deliveries.once(runId, digest, 'draft', prepare)).toThrow();
  runs.complete(publish.id);
  const step = runs.begin(runId, 'draft');
  expect(() => deliveries.once(runId, digest, 'draft', () => ({ ...draft, text: 'Different' }))).toThrow();
  expect(deliveries.once(runId, digest, 'draft', prepare)).toEqual(draft);
  runs.complete(step.id);
  runs.finish(runId, 'completed');
  const again = (await start()).deliveries;
  expect(again.once(runId, digest, 'push', push)).toEqual(pushed);
  expect(again.once(runId, digest, 'mr', open)).toEqual(opened);
  expect(again.once(runId, digest, 'draft', prepare)).toEqual(draft);
  expect(again.drafts()).toEqual([{ runId, result: draft }]);
  expect(count).toEqual({ push: 1, mr: 1, draft: 1 });
  readDb('state/runtime.db', db => {
    const audit = db.prepare("SELECT action,fields FROM audit_log WHERE action LIKE 'replay.%' ORDER BY id").all();
    expect(audit).toHaveLength(3);
    expect(JSON.stringify(audit)).not.toContain('Draft');
    expect(() => db.exec('UPDATE delivery_steps SET step=step')).toThrow('append-only');
    expect(() => db.exec('DELETE FROM delivery_steps')).toThrow('append-only');
    expect(() => db.exec('INSERT OR REPLACE INTO delivery_steps SELECT * FROM delivery_steps')).toThrow('append-only');
  });
});

it('opens profiles with an old unbounded retention setting, without accepting a new one', async () => {
  const db = await start();
  db.setSettings('data', { logLevel: 'debug', logRetentionDays: 30 });
  readDb('flow.db', file => {
    file.prepare("UPDATE settings SET value=json_set(value, '$.logRetentionDays', 3651) WHERE name='data'").run();
  });
  const updated = await start();
  expect(updated.getSettings('data')).toEqual({ ...settingsDefaults.data, logLevel: 'debug', logRetentionDays: 3650 });
  expect(() => updated.setSettings('data', { logRetentionDays: 3651 })).toThrow();
});


it('keeps cursors, step writes, target authorizations and de-duplication scoped by the selected adapter', async () => {
  const { runs, run, card } = await approval();
  store!.sentry.save(null, 'sample:241');
  const step = runs.activeStep(run.id)!;
  const input = run.event;
  store!.close();
  store = await openStorage(home, { mode: 'live', migrationsFolder });
  expect(store.sentry.read()).toBeNull();
  expect(store.runs.activeStep(run.id)).toBeUndefined();
  expect(() => store!.runs.complete(step.id)).toThrow();
  expect(() => store!.inbox.get(card.id)).toThrow();
  expect(store.runs.list()).toEqual([]);
  const second = store.runs.enqueue('sentry-fix', input);
  expect(second.created).toBe(true);
  expect(second.run.id).not.toBe(run.id);
  const original = await start();
  expect(original.sentry.read()).toBe('sample:241');
  expect(original.runs.enqueue('sentry-fix', input).created).toBe(false);
  expect(original.inbox.get(card.id)).toEqual(card);
  original.inbox.decideAndResume({ id: card.id, version: card.version, digest: card.digest, decision: 'approve' });
  original.close();
  store = await openStorage(home, { mode: 'replay', migrationsFolder });
  expect(() => store!.deliveries.approved(run.id)).toThrow('Missing delivery authorization');
});


it('upgrades pre-versioned PAY-241 history and keeps queued graph bindings across a restart', async () => {
  const old = join(home, 'stage1');
  cpSync(migrationsFolder, old, { recursive: true });
  const path = join(old, 'runtime/meta/_journal.json');
  const journal = JSON.parse(readFileSync(path, 'utf8'));
  journal.entries = journal.entries.slice(0, 5);
  writeFileSync(path, JSON.stringify(journal));
  (await start(old)).close();
  store = undefined;
  const id = crypto.randomUUID();
  const input = { source: 'manual' as const, project: 'billing-api', key: 'first', title: 'PAY-241', time: new Date().toISOString() };
  readDb('state/runtime.db', db => {
    db.prepare("INSERT INTO events (id,source,dedup_key,payload) VALUES (?,'manual','old',?)").run(id, JSON.stringify(input));
    db.prepare("INSERT INTO runs (id,workflow_id,event_id,mode,status,priority,started_at) VALUES (?,'sentry-fix',?,'replay','completed',0,?)").run(id, id, Date.now());
  });
  const { runs } = await start();
  expect(runs.get(id)).toMatchObject({ workflowId: 'sentry-fix', status: 'completed', event: input });
  expect(runs.get(id)).not.toHaveProperty('version');
  const version = { revision: 2, digest: 'a'.repeat(64) };
  expect(() => runs.enqueue('digest', input)).toThrow();
  expect(() => runs.enqueue('engine-check', input, 0, version)).toThrow();
  const one = runs.enqueue('digest', input, 1, version);
  const two = runs.enqueue('analysis', input, 1, version);
  expect(two.run.id).not.toBe(one.run.id);
  const restarted = (await start()).runs;
  expect(restarted.claim(1, ['digest'])).toMatchObject({ id: one.run.id, version });
  expect(() => restarted.begin(one.run.id, 'agent')).toThrow();
  expect(restarted.begin(one.run.id, 'agent', 'author').nodeId).toBe('author');
  expect(restarted.get(two.run.id)).toMatchObject({ version, status: 'queued' });
});

it('separates chat history, route and request identities by owner and conversation', async () => {
  const { chats } = await start();
  const owner = 'a'.repeat(64);
  const other = 'b'.repeat(64);
  const thread = crypto.randomUUID();
  const route = chats.bind(owner, { kind: 'process', id: 'digest', version: { revision: 1, digest: owner } });
  chats.store(owner, thread, route, [{ role: 'user', text: 'Сводка за ночь' }]);
  expect(chats.list(other)).toEqual([]);
  expect(chats.route(other)).toEqual({ kind: 'personal' });
  expect(() => chats.archive(other, thread)).toThrow();
  expect(() => chats.store(other, thread, route, [{ role: 'user', text: 'Замена' }])).toThrow();
  expect(() => chats.store(owner, thread, { kind: 'personal' }, [{ role: 'user', text: 'Замена' }])).toThrow();
  const key = crypto.randomUUID();
  const { id } = chats.reserve(owner, thread, key, route, 'Сводка');
  expect(() => chats.input(id, owner)).toThrow();
  expect(() => chats.reserve(owner, thread, key, route, 'Замена')).toThrow();
  expect(() => chats.reserve(owner, crypto.randomUUID(), key, route, 'Сводка')).toThrow();
  chats.abandon(id);
  const second = (await start()).chats;
  expect(second.route(owner)).toEqual(route);
  expect(second.list(owner)[0]).toMatchObject({ id: thread, title: 'Сводка за ночь' });
  expect(second.archive(owner, thread).messages).toEqual([{ role: 'user', text: 'Сводка за ночь' }]);
});

it('finds, pins, archives and deletes chat sessions together with their Codex threads', async () => {
  const { chats } = await start();
  const owner = 'a'.repeat(64), other = 'b'.repeat(64);
  const [first, second, third] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  chats.store(owner, first, { kind: 'personal' }, [{ role: 'user', text: 'Где считается лимит' }, { role: 'assistant', text: 'В модуле Квоты' }]);
  chats.store(owner, second, { kind: 'personal' }, [{ role: 'user', text: 'Возврат для заказа' }], { memory: true });
  // The title stays with the session when its first message leaves the window.
  chats.store(owner, first, { kind: 'personal' }, [{ role: 'assistant', text: 'В модуле Квоты' }]);
  expect(chats.list(owner, { query: 'квоты' }).map(row => row.title)).toEqual(['Где считается лимит']);
  expect(chats.list(other, { query: 'квоты' })).toEqual([]);
  // Case and «ё» do not matter, and no mark of SQLite's patterns means anything.
  expect(chats.list(owner, { query: 'КВОТЫ' })).toHaveLength(1);
  expect(chats.list(owner, { query: '%' })).toEqual([]);
  expect(chats.update(owner, second, { title: 'Возвраты', pinned: true })).toMatchObject({ title: 'Возвраты', pinned: true, archived: false });
  expect(() => chats.update(other, second, { pinned: false })).toThrow();
  chats.store(owner, first, { kind: 'personal' }, [{ role: 'user', text: 'Ещё вопрос' }]);
  expect(chats.list(owner).map(row => row.id)).toEqual([second, first]);
  chats.update(owner, first, { archived: true });
  expect(chats.list(owner).map(row => row.id)).toEqual([second]);
  expect(chats.list(owner, { archived: true }).map(row => row.id)).toEqual([first]);
  // A new message brings an archived session back.
  chats.store(owner, first, { kind: 'personal' }, [{ role: 'user', text: 'Ещё вопрос' }]);
  expect(chats.list(owner, { archived: true })).toEqual([]);

  chats.attach(second, 'codex-1');
  chats.attach(second, 'codex-2');
  expect(chats.continuation(owner, second)).toEqual({ memory: true, thread: 'codex-2' });
  expect(chats.continuation(owner, first)).toEqual({ memory: false, thread: undefined });
  // The model, the effort and the context usage stay with the session.
  const settings = { memory: false, model: { model: 'gpt-6.2-sol', effort: 'high' }, context: { tokens: 62_000, window: 272_000 } };
  chats.remember(other, second, settings);
  expect(chats.continuation(owner, second).model).toBeUndefined();
  chats.remember(owner, second, settings);
  expect(chats.continuation(owner, second)).toEqual({ ...settings, thread: 'codex-2' });
  chats.store(owner, second, { kind: 'personal' }, [{ role: 'user', text: 'Возврат для заказа' }], { memory: true, model: { model: 'gpt-6.2-sol' } });
  expect(chats.continuation(owner, second)).toEqual({ memory: true, model: { model: 'gpt-6.2-sol' }, thread: 'codex-2' });
  expect(() => chats.remember(owner, second, { memory: true, model: { model: 'Not a model' } })).toThrow();
  expect(() => chats.remove(other, second)).toThrow();
  const removed = chats.remove(owner, second);
  expect(chats.list(owner, { query: 'возврат' })).toEqual([]);
  expect(() => chats.archive(owner, second)).toThrow();
  expect(() => chats.store(owner, second, { kind: 'personal' }, [{ role: 'user', text: 'Поздний ответ' }])).toThrow();
  expect(chats.purge(removed - 1)).toBe(1);
  expect(() => chats.restore(other, second)).toThrow();
  expect(chats.restore(owner, second)).toMatchObject({ title: 'Возвраты', pinned: true });
  expect(chats.purge(chats.remove(owner, second))).toBe(0);
  expect(() => chats.restore(owner, second)).toThrow();
  expect(chats.forgotten().sort()).toEqual(['codex-1', 'codex-2']);
  chats.forgot('codex-1');
  readDb('state/runtime.db', db => {
    expect(db.prepare('SELECT count(*) FROM threads WHERE id=?').pluck().get(second)).toBe(0);
    expect(db.prepare('SELECT count(*) FROM messages WHERE thread_id=?').pluck().get(second)).toBe(0);
  });
  expect((await start()).chats.forgotten()).toEqual(['codex-2']);

  // A run that still reads its message keeps the session until it ends.
  const route = { kind: 'process', id: 'digest', version: { revision: 1, digest: owner } } as const;
  const later = await start();
  later.chats.store(owner, third, route, [{ role: 'user', text: 'Сводка' }]);
  const { id } = later.chats.reserve(owner, third, crypto.randomUUID(), route, 'Сводка');
  const run = later.runs.enqueue('digest', { source: 'chat', key: 'one', project: 'billing', title: 'Сообщение из чата',
    time: new Date().toISOString() }, 0, route.version, { id }).run;
  const at = later.chats.remove(owner, third);
  expect(later.chats.purge(at)).toBe(1);
  later.runs.finish(run.id, 'cancelled');
  expect(later.chats.purge(at)).toBe(0);
});

it('removes expired details without resurrecting a delivery, hiding active runs or removing approval receipts', async () => {
  const { runs, run, inbox, card } = await approval();
  const cutoff = Date.now() + 2000;
  expect(runs.prune(cutoff)).toBe(0);
  inbox.decideAndResume({ id: card.id, version: card.version, digest: card.digest, decision: 'reject' });
  runs.claim(1, ['sentry-fix']);
  const step = runs.begin(run.id, 'decision');
  runs.complete(step.id, { summary: 'private detail' });
  runs.finish(run.id, 'completed');
  const other = runs.enqueue('engine-check', { source: 'manual', key: 'other', project: 'billing',
    title: 'Проверка', time: new Date().toISOString() });
  expect(runs.prune(0)).toBe(0);
  expect(runs.prune(cutoff)).toBe(1);
  expect(runs.prune(cutoff)).toBe(0);
  expect(runs.list().map(row => row.id)).toEqual([other.run.id]);
  expect(runs.find(run.id)).toBeUndefined();
  expect(() => runs.detail(run.id)).toThrow();
  expect(runs.enqueue(run.workflowId, run.event).created).toBe(false);
  expect(inbox.get(card.id).status).toBe('rejected');
  readDb('state/runtime.db', db => {
    expect(db.prepare('SELECT summary FROM steps WHERE id=?').pluck().get(step.id)).toBeNull();
    expect(db.prepare('SELECT count(*) FROM approvals').pluck().get()).toBe(1);
    expect(db.prepare("SELECT count(*) FROM audit_log WHERE action='retention.prune'").pluck().get()).toBe(1);
  });
  expect((await start()).runs.recent({})).toHaveLength(1);
});

it('keeps a public training example readable but isolates a legacy unowned edit', async () => {
  const { inbox, card } = await approval();
  const { id, version, digest } = card;
  expect(inbox.visible(id,'a'.repeat(64))).toBe(true);
  inbox.decide({ id, version, digest, decision: 'edit', patch: 'Личная правка' });
  expect(inbox.visible(id,'a'.repeat(64))).toBe(false);
  expect(inbox.visible(id)).toBe(false);
});
