import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { ipcFailure, type RequestChannel } from '@flow/shared';
import { companyConnections, secretFor } from './company-connections';
import { dispatch } from './gateway';
import { memoryVault } from './secrets';
import { uiUrl } from './ui-protocol';

const sender = { mainFrame: { url: uiUrl + '#/settings' } };
const caller = { sender, senderFrame: sender.mainFrame };
const token = 'glpat-Zx81kQ3vP0wLm2Rt7Yb4';
const gitlab = {
  kind: 'gitlab', name: 'gitlab-main', origin: 'https://gitlab.company.test/', projects: ['payments/billing-api'],
  token: '${secret:company.gitlab-main.token}',
};
let db: Storage, home: string, keychain: Map<string, string>, failing: boolean, refusing = false, changes: string[];
let service: ReturnType<typeof companyConnections>;
const call = (channel: RequestChannel, ...args: unknown[]) => dispatch(caller, sender, service.handlers, channel, args);

beforeEach(async () => {
  home = mkdtempSync(join(realpathSync(tmpdir()), 'flow-company-'));
  for (const name of ['state', 'backups']) mkdirSync(join(home, name), { recursive: true });
  db = await openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  keychain = new Map(); failing = false; changes = [];
  service = companyConnections({
    store: db.companyConnections, changed: (before, after) => changes.push((after ?? before)!.name),
    vault: {
      async put(name, value) { if (failing || refusing) throw new Error('keychain'); keychain.set(name, value); return '${secret:' + name + '}'; },
      async remove(name) { if (failing) throw new Error('keychain'); return keychain.delete(name); },
    },
  });
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

function files(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? files(join(folder, entry.name)) : [join(folder, entry.name)]);
}

it('keeps the token in the keychain only: not in flow.db, runtime.db, the audit or any IPC reply', async () => {
  const saved = await call('company.connections.save', { connection: gitlab, expected: null, secrets: { token } });
  expect(saved).toMatchObject({ ok: true, value: { ok: true, item: { connection: gitlab, revision: 1 } } });
  expect(keychain).toEqual(new Map([['company.gitlab-main.token', token]]));
  const listed = await call('company.connections.list');
  expect(listed).toMatchObject({ ok: true, value: [{ connection: gitlab, revision: 1 }] });
  expect(JSON.stringify([saved, listed])).not.toContain(token);
  db.close();
  for (const file of files(home)) expect(readFileSync(file).includes(token), file).toBe(false);
  const runtime = new Database(join(home, 'state', 'runtime.db'), { readonly: true });
  expect(runtime.prepare("SELECT action,target,fields FROM audit_log WHERE action LIKE 'company.%'").all())
    .toEqual([{ action: 'company.connection.add', target: 'gitlab-main', fields: '["gitlab",1]' }]);
  runtime.close();
  db = await openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
});

it('refuses references the core did not assign and secrets the connection does not use', async () => {
  for (const ref of ['${secret:openai}', '${secret:company.other.token}', '${secret:company.gitlab-main.password}']) {
    expect(await call('company.connections.save', { connection: { ...gitlab, token: ref }, expected: null, secrets: { token } }))
      .toEqual(ipcFailure('INVALID_REQUEST'));
  }
  expect(await call('company.connections.save', { connection: gitlab, expected: null, secrets: { token, password: 'x' } }))
    .toEqual(ipcFailure('INVALID_REQUEST'));
  expect(await call('company.connections.save', { connection: gitlab, expected: null, secrets: { token: 'a\nb' } }))
    .toEqual(ipcFailure('INVALID_REQUEST'));
  expect(keychain.size).toBe(0);
  expect(db.companyConnections.list()).toEqual([]);
});

it('asks for every secret again when the address or the CA changes', async () => {
  expect(await service.handlers['company.connections.save']!({ connection: gitlab as never, expected: null, secrets: {} }))
    .toEqual({ ok: false, problem: 'secretRequired' });
  await service.handlers['company.connections.save']!({ connection: gitlab as never, expected: null, secrets: { token } });
  // Projects change; the token stays where it was.
  const projects = { ...gitlab, projects: ['payments/billing-api', 'payments/ledger'] };
  expect(await service.handlers['company.connections.save']!({ connection: projects as never, expected: 1, secrets: {} }))
    .toMatchObject({ ok: true, item: { revision: 2 } });
  const moved = { ...projects, origin: 'https://gitlab.elsewhere.test/' };
  expect(await service.handlers['company.connections.save']!({ connection: moved as never, expected: 2, secrets: {} }))
    .toEqual({ ok: false, problem: 'secretRequired' });
  const ca = { ...projects, ca: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n' };
  expect(await service.handlers['company.connections.save']!({ connection: ca as never, expected: 2, secrets: {} }))
    .toEqual({ ok: false, problem: 'secretRequired' });
  expect(db.companyConnections.get('gitlab-main')).toMatchObject({ connection: projects, revision: 2 });
  expect(await service.handlers['company.connections.save']!({ connection: moved as never, expected: 2, secrets: { token: 'new-token-value' } }))
    .toMatchObject({ ok: true, item: { connection: moved, revision: 3 } });
  expect(keychain.get('company.gitlab-main.token')).toBe('new-token-value');
});

it('removes a secret the connection stops using and every secret with the connection', async () => {
  const jira = { kind: 'jira', name: 'jira', origin: 'https://jira.company.test/', projects: ['PAY'],
    auth: { scheme: 'basic', user: 'svc-flow', password: '${secret:company.jira.password}' } };
  await service.handlers['company.connections.save']!({ connection: jira as never, expected: null, secrets: { password: 'pw-1' } });
  const bearer = { ...jira, auth: { scheme: 'bearer', token: '${secret:company.jira.token}' } };
  expect(await service.handlers['company.connections.save']!({ connection: bearer as never, expected: 1, secrets: {} }))
    .toEqual({ ok: false, problem: 'secretRequired' });
  await service.handlers['company.connections.save']!({ connection: bearer as never, expected: 1, secrets: { token: 'pat-2' } });
  expect([...keychain.keys()]).toEqual(['company.jira.token']);
  expect(await service.handlers['company.connections.remove']!({ name: 'jira', expected: 1 })).toEqual({ ok: false, problem: 'stale' });
  expect(await service.handlers['company.connections.remove']!({ name: 'jira', expected: 2 })).toEqual({ ok: true });
  expect(keychain.size).toBe(0);
  expect(db.companyConnections.list()).toEqual([]);
  expect(changes).toEqual(['jira', 'jira', 'jira']);
});

it('reports stale editors, taken names and a keychain that refuses, without changing anything', async () => {
  await service.handlers['company.connections.save']!({ connection: gitlab as never, expected: null, secrets: { token } });
  expect(await service.handlers['company.connections.save']!({ connection: gitlab as never, expected: null, secrets: { token: 'x' } }))
    .toEqual({ ok: false, problem: 'nameTaken' });
  const sentry = { kind: 'sentry', name: 'gitlab-main', origin: 'https://sentry.company.test/', organization: 'company',
    projects: ['billing-api'], token: '${secret:company.gitlab-main.token}' };
  expect(await service.handlers['company.connections.save']!({ connection: sentry as never, expected: 1, secrets: { token: 'x' } }))
    .toEqual({ ok: false, problem: 'nameTaken' });
  expect(await service.handlers['company.connections.save']!({ connection: gitlab as never, expected: 7, secrets: {} }))
    .toEqual({ ok: false, problem: 'stale' });
  failing = true;
  expect(await service.handlers['company.connections.save']!({ connection: gitlab as never, expected: 1, secrets: { token: 'other' } }))
    .toEqual({ ok: false, problem: 'keychain' });
  expect(keychain.get('company.gitlab-main.token')).toBe(token);
  expect(db.companyConnections.get('gitlab-main')?.revision).toBe(1);
  // The document goes even when the keychain keeps the token; the editor says so.
  expect(await service.handlers['company.connections.remove']!({ name: 'gitlab-main', expected: 1 })).toEqual({ ok: false, problem: 'keychain' });
  expect(db.companyConnections.list()).toEqual([]);
});

it('keeps company secrets of the test build in memory, and nothing else', async () => {
  const redactor = createRedactor();
  const vault = memoryVault(name => name.startsWith('company.'), redactor);
  expect(await vault.put('company.gitlab-main.token', token)).toBe('${secret:company.gitlab-main.token}');
  await expect(vault.put('openai', 'sk-test')).rejects.toThrow();
  expect(redactor.text('token ' + token)).not.toContain(token);
});

it('keeps one connection per polled or signed-in system, and any number of observability ones', async () => {
  const save = service.handlers['company.connections.save']!;
  await save({ connection: gitlab as never, expected: null, secrets: { token } });
  const second = { ...gitlab, name: 'gitlab-second', token: '${secret:company.gitlab-second.token}' };
  expect(await save({ connection: second as never, expected: null, secrets: { token } })).toEqual({ ok: false, problem: 'kindTaken' });
  const limits = { timeoutSeconds: 20, maxResults: 200, maxRangeHours: 24, maxBytes: 1 << 20 };
  for (const name of ['grafana-a', 'grafana-b']) {
    const grafana = { kind: 'grafana', name, origin: 'https://grafana.company.test/', datasources: ['prom'], limits,
      token: '${secret:company.' + name + '.token}' };
    expect(await save({ connection: grafana as never, expected: null, secrets: { token: 'glsa-' + name } })).toMatchObject({ ok: true });
  }
});

// S6-15: the new token is in the keychain a moment before the new address is in the database.
it('gives no secret of a connection while it is being replaced, nor to a reader who began before', async () => {
  await call('company.connections.save', { connection: gitlab, expected: null, secrets: { token } });
  const read = async () => keychain.get('company.gitlab-main.token')!;
  await expect(secretFor({ name: 'gitlab-main' }, read)).resolves.toBe(token);
  let release = () => {};
  const early = secretFor({ name: 'gitlab-main' }, () => new Promise<string>(resolve => { release = () => { void read().then(resolve); }; }));
  const saving = call('company.connections.save', { connection: { ...gitlab, origin: 'https://other.company.test/' }, expected: 1, secrets: { token: 'glpat-new' } });
  await Promise.resolve();
  const during = secretFor({ name: 'gitlab-main' }, read);
  await expect(Promise.all([during, saving])).rejects.toThrow('being replaced');
  await saving;
  release();
  await expect(early).rejects.toThrow('was replaced');
  await expect(secretFor({ name: 'gitlab-main' }, read)).resolves.toBe('glpat-new');
  // Another address, and the keychain or the database fails half way: no secret is left for the wrong address.
  const moved = { connection: { ...gitlab, origin: 'https://third.company.test/' }, expected: 2, secrets: { token: 'glpat-third' } };
  const save = vi.spyOn(db.companyConnections, 'save').mockImplementationOnce(() => { throw new Error('disk full'); });
  await call('company.connections.save', moved);
  save.mockRestore();
  expect(keychain.size).toBe(0);
  expect(db.companyConnections.get('gitlab-main')!.connection).toMatchObject({ origin: 'https://other.company.test/' });
  refusing = true;
  expect(await call('company.connections.save', moved)).toMatchObject({ ok: true, value: { ok: false, problem: 'secretLost' } });
  refusing = false;
  expect(keychain.size).toBe(0);
  expect(await call('company.connections.save', { ...moved, expected: 3 })).toMatchObject({ value: { ok: true } });
  // A failed save does not block the connection.
  failing = true;
  await call('company.connections.save', { connection: { ...gitlab, origin: 'https://third.company.test/' }, expected: 4, secrets: { token: 'x' } });
  await expect(secretFor({ name: 'gitlab-main' }, read)).resolves.toBe('glpat-third');
});
