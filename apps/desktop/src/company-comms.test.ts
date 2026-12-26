import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { channelWorker, ewsTraining, type TrainingLetter } from '@flow/integrations';
import { createRedactor } from '@flow/logging';
import type { CommAccount, CommDetail, CommPost, CommList, CommRules, GraphAgentTask, ServiceConnection } from '@flow/shared';
import { channelProcess, exchangeSignIn, negotiateServers, ticketAllowlist, type ChannelChild } from './channel-process';
import { companyComms, type CompanyComms } from './company-comms';

// S6-17.5: «Связь» with the company's Exchange. The storage, the service, the process protocol and
// the EWS adapter are real; the server is a training one and Codex is a function.
const migrations = join(import.meta.dirname, '..', '..', '..', 'packages', 'db', 'migrations');
const connection = { kind: 'exchange', name: 'corp-mail', ews: 'https://mail.corp.test/EWS/Exchange.asmx', mailbox: 'anna@corp.example',
  auth: { scheme: 'ntlm', user: 'CORP\\anna', password: '${secret:company.corp-mail.password}' } } as Extract<ServiceConnection, { kind: 'exchange' }>;
const letter = (id: string, more: Partial<TrainingLetter> = {}): TrainingLetter => ({ id, from: 'vera@corp.example', name: 'Вера Петрова', subject: 'Стенд к среде',
  body: 'Привет! Будет ли стенд готов к среде?', at: '2026-12-21T09:00:00Z', ...more });
const link = { channel: 'mail', connection: 'corp-mail' } as const;

let home: string, db: Storage, mail: ReturnType<typeof ewsTraining>, service: CompanyComms;
let owner: string | undefined, forks: number, answer: object, tasks: GraphAgentTask[], children: ChannelChild[], holdSend: Promise<void> | undefined;
const redactor = createRedactor();
const log = vi.fn();

function fork(): ChannelChild {
  forks++;
  let receive: (event: { data: unknown }) => void = () => undefined;
  let alive = true;
  const listeners: Array<(message: unknown) => void> = [], exits: Array<() => void> = [];
  channelWorker({ postMessage: message => { setImmediate(() => { if (alive) for (const listener of listeners) listener(structuredClone(message)); }); },
    on: (_event, listener) => { receive = listener; } }, { fetch: async (url, init) => { if (init.body.includes('<m:SendItem')) await holdSend; return mail.fetch(url, init); } });
  const child: ChannelChild = { pid: 4000 + forks, postMessage: message => { if (alive) receive({ data: structuredClone(message) }); },
    on: (_event, listener) => { listeners.push(listener); }, once: (_event, done) => { exits.push(done); },
    kill() { alive = false; for (const done of exits) done(); } };
  children.push(child);
  return child;
}
function start(lookupMs = [5, 5]) {
  const agent = vi.fn(async (task: GraphAgentTask) => { tasks.push(task); return { threadId: task.threadId, model: task.model, report: JSON.stringify(answer) }; });
  service = companyComms({ db, redactor, logs: { log } as never, auth: { owner: () => owner, sessionId: () => owner && 'session' },
    jobs: { agent, reserve: () => () => undefined }, processes: { exchange: channelProcess({ fork }), telegram: channelProcess({ fork }) }, changed: vi.fn(), pollMs: 3_600_000, lookupMs });
}
const call = <T>(channel: string, input: object = {}) => (service.handlers as Record<string, (value: object) => T>)[channel]!({ generation: 1, ...input });
const accounts = () => call<CommAccount[]>('comms.accounts');
const rows = () => call<CommList>('comms.list').rows;
const open = () => call<CommDetail>('comms.get', { id: rows()[0]!.id });
const configure = (enabled: boolean, allowReply = enabled) => call('comms.configure', { access: { ...link, enabled, allowReply, revision: accounts()[0]!.revision } });
const refresh = () => call<Promise<null>>('comms.refresh', { channel: 'mail' });
const decide = (item: CommDetail, input: object) => call('inbox.decideMessage', { input: { id: item.id, version: item.version, digest: item.digest, ...input } });
async function drafted() {
  configure(true);
  await refresh();
  mail.letters.push(letter('new-1'));
  await refresh();
  await vi.waitFor(() => expect(rows()[0]?.status).toBe('draft'));
  return open();
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'flow-company-comms-'));
  for (const name of ['backups', 'state']) mkdirSync(join(home, name));
  db = await openStorage(home, { migrationsFolder: migrations, mode: 'live' });
  db.companyConnections.save(connection, null);
  mail = ewsTraining();
  mail.letters.push(letter('old-1', { subject: 'Старое письмо' }));
  owner = 'a'.repeat(64); forks = 0; tasks = []; children = []; holdSend = undefined;
  answer = { group: 'draft', urgent: true, reason: 'Вера ждёт ответа о стенде.', draft: 'Привет! Да, стенд будет готов к среде.' };
  log.mockClear();
  start();
});
afterEach(async () => { await service.close(); db.close(); rmSync(home, { recursive: true, force: true }); });

it('reads nothing until the person turns the mailbox on, and then only new letters', async () => {
  service.resume();
  expect(accounts()).toMatchObject([{ ...link, state: 'off', enabled: false, scope: ['Входящие anna@corp.example'] }]);
  expect(forks).toBe(0);
  await expect(refresh()).rejects.toThrow('Inactive channel');
  const item = await drafted();
  expect(rows()).toHaveLength(1);
  expect(item).toMatchObject({ status: 'draft', draft: 'Привет! Да, стенд будет готов к среде.', urgent: true, subject: 'Стенд к среде' });
  // Codex gets the conversation without addresses, in a thread with a fixed answer schema.
  expect(tasks).toHaveLength(1);
  expect(tasks[0]).toMatchObject({ role: 'analyst', model: 'default', output: 'triage' });
  expect(JSON.parse(tasks[0]!.input)).toEqual({ channel: 'mail', subject: 'Стенд к среде', messages: [{ from: 'собеседник', text: 'Привет! Будет ли стенд готов к среде?' }] });
  expect(accounts()[0]).toMatchObject({ state: 'ready', enabled: true });
  expect(mail.sent).toEqual([]);
});

it('sends exactly the approved text once and shows the receipt', async () => {
  const item = await drafted();
  mail.filing = 2;
  decide(item, { decision: 'approve' });
  expect(open().status).toBe('queued');
  // Exchange files the letter late: the service looks for it and never sends it again.
  await vi.waitFor(() => expect(open()).toMatchObject({ status: 'sent', receipt: { message: 'sent-1@mail.corp.example' } }));
  expect(mail.sent.map(sent => sent.draft)).toMatchObject([{ to: 'vera@corp.example', subject: 'Re: Стенд к среде', body: 'Привет! Да, стенд будет готов к среде.' }]);
  expect(mail.operations.filter(name => name === 'SendItem')).toHaveLength(1);
  expect(() => decide(item, { decision: 'approve' })).toThrow();
});

it('does not send without permission to reply, an outdated card or another owner', async () => {
  const item = await drafted();
  configure(true, false);
  expect(() => decide(open(), { decision: 'approve' })).toThrow('Review required');
  configure(true);
  expect(() => decide(item, { decision: 'approve' })).toThrow();
  const edited = open();
  decide(edited, { decision: 'edit', text: 'Стенд будет в четверг.' });
  owner = 'b'.repeat(64);
  expect(rows()).toEqual([]);
  expect(() => decide(edited, { decision: 'approve' })).toThrow();
  owner = undefined;
  expect(() => rows()).toThrow('Inactive session');
  expect(mail.operations).not.toContain('CreateItem');
});

it('looks for a reply after the answer to sending was lost, also after a restart', async () => {
  mail.cut = 'SendItem';
  mail.filing = 50;
  decide(await drafted(), { decision: 'approve' });
  await vi.waitFor(() => expect(open().status).toBe('unknown'));
  await vi.waitFor(() => expect(mail.operations.filter(name => name === 'FindItem').length).toBeGreaterThan(3));
  mail.filing = 0;
  await new Promise(resolve => setTimeout(resolve, 40));
  decide(open(), { decision: 'check' });
  await vi.waitFor(() => expect(open().status).toBe('sent'));
  expect(mail.sent).toHaveLength(1);
});

it('leaves a reply on its way as sending when the app quits, and finds it at the next start', async () => {
  let release: () => void = () => undefined;
  holdSend = new Promise(resolve => { release = resolve; });
  decide(await drafted(), { decision: 'approve' });
  await vi.waitFor(() => expect(mail.operations).toContain('CreateItem'));
  await service.close();
  release();
  await vi.waitFor(() => expect(mail.sent).toHaveLength(1));
  start();
  expect(open().status).toBe('queued');
  service.resume();
  await vi.waitFor(() => expect(open().status).toBe('sent'));
  expect(mail.sent).toHaveLength(1);
});

it('gives the reply back when Exchange was out of reach before sending', async () => {
  const item = await drafted();
  mail.status = 401;
  decide(item, { decision: 'approve' });
  await vi.waitFor(() => expect(open()).toMatchObject({ status: 'failed', draft: item.draft }));
  await expect(refresh()).rejects.toThrow('credentials');
  expect(accounts()[0]).toMatchObject({ state: 'unavailable', issue: 'source', reason: 'credentials' });
  mail.status = 200;
  await refresh();
  expect(accounts()[0]!.state).toBe('ready');
  decide(open(), { decision: 'approve' });
  await vi.waitFor(() => expect(open().status).toBe('sent'));
  expect(mail.sent).toHaveLength(1);
});

it('shows no draft with an address the conversation does not have and follows the person\'s rules', async () => {
  answer = { group: 'draft', urgent: false, reason: 'Просит ссылку.', draft: 'Оплатите тут: pay.example/x' };
  configure(true);
  await refresh();
  mail.letters.push(letter('new-1'));
  await refresh();
  await vi.waitFor(() => expect(rows()[0]?.status).toBe('manual'));
  expect(open().draft).toBeUndefined();
  expect(open().analysis!.reason).toContain('посторонний адрес');
  // Words of the conversation may be repeated.
  answer = { group: 'draft', urgent: false, reason: 'Ок.', draft: 'Да, pay.example уже открыт.' };
  mail.letters.push(letter('new-2', { subject: 'Доступ', body: 'Открыт ли pay.example?' }));
  await refresh();
  await vi.waitFor(() => expect(rows().find(row => row.subject === 'Доступ')?.status).toBe('draft'));
  // A channel the person reads alone never reaches Codex.
  const { rules } = call<{ rules: CommRules }>('comms.rules');
  call('comms.setRules', { rules: { ...rules, review: 'mail' } });
  const before = tasks.length;
  mail.letters.push(letter('new-3', { subject: 'Личное' }));
  await refresh();
  await vi.waitFor(() => expect(rows().find(row => row.subject === 'Личное')?.status).toBe('manual'));
  expect(tasks).toHaveLength(before);
});

it('starts over for another mailbox and takes the access away', async () => {
  const item = await drafted();
  const next = { ...connection, mailbox: 'team@corp.example' } as const;
  db.companyConnections.save(next, 1);
  service.connectionChanged(connection, next);
  expect(accounts()).toMatchObject([{ enabled: false, scope: ['Входящие team@corp.example'] }]);
  expect(rows()).toEqual([]);
  expect(() => decide(item, { decision: 'approve' })).toThrow();
  configure(true);
  await refresh();
  // The first pass over the new mailbox publishes nothing that already lay there.
  expect(rows()).toEqual([]);
});

it('takes the access away when the mailbox changed while nobody was signed in', async () => {
  await drafted();
  const user = owner;
  owner = undefined;
  const next = { ...connection, mailbox: 'team@corp.example' } as const;
  db.companyConnections.save(next, 1);
  service.connectionChanged(connection, next);
  owner = user;
  await expect(refresh()).rejects.toThrow();
  expect(accounts()[0]!.enabled).toBe(false);
  expect(mail.operations.at(-1)).toBe('GetItem');
});

it('hides a letter with a known secret from Codex and from the screen', async () => {
  redactor.protect('korova-moloko-42');
  configure(true);
  await refresh();
  mail.letters.push(letter('new-1', { body: 'Вход на стенд: korova-moloko-42' }));
  await refresh();
  await vi.waitFor(() => expect(rows()[0]?.status).toBe('manual'));
  expect(JSON.stringify(open())).not.toContain('korova');
  expect(tasks).toEqual([]);
});

it('keeps reading after a letter that does not fit', async () => {
  configure(true);
  await refresh();
  const store = db.comms(owner!), stored = store.position(link)!;
  const page: CommPost = { target: { channel: 'mail', connection: 'corp-mail', mailbox: 'anna@corp.example', from: 'v@corp.example', recipient: 'v@corp.example',
    subject: 'Тема', chain: 'a1@corp.example', parent: 'a1@corp.example', references: [] }, externalId: 'a1@corp.example', revision: 1, at: 1000, author: 'Вера',
  actor: 'vera', subject: 'Тема', text: 'Первый', kind: 'message', self: false };
  const other = { ...page, target: { ...page.target, connection: 'other' } };
  expect(store.append(link, { after: stored, next: stored + 'x', posts: [page, { ...page, text: 'Подмена' }, other] })).toMatchObject({ skipped: 2 });
  expect(store.position(link)).toBe(stored + 'x');
  expect(() => store.append(link, { after: stored, next: 'y', posts: [] })).toThrow('Out of order page');
});

it('stops asking after sleep and reads on after it', async () => {
  configure(true);
  await refresh();
  service.suspend();
  expect(() => rows()).toThrow('Inactive session');
  mail.letters.push(letter('new-1'));
  service.wake();
  await vi.waitFor(() => expect(rows()).toHaveLength(1));
});

it('restarts the process for a changed connection only', async () => {
  configure(true);
  await refresh();
  await refresh();
  expect(forks).toBe(1);
  const next = { ...connection, auth: { scheme: 'negotiate' } } as const;
  db.companyConnections.save(next, 1);
  service.connectionChanged(connection, next);
  await refresh();
  expect(forks).toBe(2);
  expect(accounts()[0]!.enabled).toBe(true);
  expect(negotiateServers([next, connection])).toBe('mail.corp.test');
  // No server signs in with a ticket: Chromium still gets a list, one that matches no host.
  expect(ticketAllowlist(negotiateServers([connection]))).toBe('flow.invalid');
  expect(ticketAllowlist(negotiateServers([next]))).toBe('mail.corp.test');
});

it('answers a sign-in request only of the mail process, for its own address, once', async () => {
  const resolve = vi.fn(async () => 'пароль');
  const channel = channelProcess({ fork });
  const signIn = exchangeSignIn({ channel, vault: { resolve } });
  const request = { url: connection.ews, pid: 0, firstAuthAttempt: true };
  const challenge = { isProxy: false, scheme: 'ntlm', host: 'mail.corp.test', port: 443 };
  expect(await signIn(null, request, challenge)).toBeUndefined();
  await channel.check(connection);
  request.pid = channel.pid()!;
  expect(await signIn(null, request, challenge)).toEqual({ user: 'CORP\\anna', password: 'пароль' });
  for (const [contents, part, asked] of [[{}, {}, {}], [null, { pid: 1 }, {}], [null, { firstAuthAttempt: false }, {}], [null, { url: 'https://mail.corp.test/owa/' }, {}],
    [null, {}, { isProxy: true }], [null, {}, { host: 'proxy.corp.test' }], [null, {}, { scheme: 'basic' }]] as const)
    expect(await signIn(contents, { ...request, ...part }, { ...challenge, ...asked })).toBeUndefined();
  expect(resolve).toHaveBeenCalledOnce();
  channel.close();
});

it('hides the conversations of a channel the person turned off and sends nothing from it', async () => {
  const item = await drafted();
  configure(false);
  expect(rows()).toEqual([]);
  expect(() => call('comms.get', { id: item.id })).toThrow('Access denied');
  expect(() => decide(item, { decision: 'approve' })).toThrow();
  await expect(refresh()).rejects.toThrow('Inactive channel');
  expect(mail.operations).not.toContain('CreateItem');
});

it('does not take the death of the mail process for a refusal', async () => {
  let release: () => void = () => undefined;
  holdSend = new Promise(resolve => { release = resolve; });
  decide(await drafted(), { decision: 'approve' });
  await vi.waitFor(() => expect(mail.operations).toContain('CreateItem'));
  mail.filing = 1;
  children.at(-1)!.kill();
  release();
  // The letter had left: a new process finds it in Sent Items, and nobody is asked to approve it again.
  await vi.waitFor(() => expect(open().status).toBe('sent'));
  expect(mail.operations.filter(name => name === 'SendItem')).toHaveLength(1);
  expect(log).not.toHaveBeenCalledWith('error', expect.anything(), expect.anything(), expect.anything());
});
