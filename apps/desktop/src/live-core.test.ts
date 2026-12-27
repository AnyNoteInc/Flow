import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createConfigService } from '@flow/config';
import { openStorage, type Storage } from '@flow/db';
import type { N8nApi } from '@flow/engine';
import { normalizeIssue, readObservability, recordedObservability } from '@flow/integrations';
import { createRedactor, createSessionLogger } from '@flow/logging';
import { companySummaryGraph, defaultObservabilityLimits, issueStatusWatch, reviewPayload, type AccessSettings, type CompanyCommit, type CompanyMergeRequest, type MemoryPacket, type RoutedEvent, type ServiceConnection, type StepKind, type WorkflowTask } from '@flow/shared';
import type { ToolCatalog } from '@flow/mcp';
import { localProject } from './access';
import type { Decision } from './computer-access';
import { localPaths } from './watch-local';
import { observationReader } from './watch-read';
import { authorizedStep } from './agent-scope';
import { authorizeCompanyDelivery } from './company-delivery';
import type * as CompanyFixModule from './company-fix';
import { WriteRefused, type CompanySources } from './company-sources';
import { processMemories } from './process-memory';
import { createProcesses } from './processes';
import { companyFacts } from './repositories';

// S6-17.3e1: the core assembled as outside the test profile. Only the edges are replaced: Electron, n8n,
// the Codex threads, the GitLab address (a local bare repository) and the repository's own commands.
const edges = vi.hoisted(() => ({ origin: '', open: vi.fn(async () => {}) }));
vi.mock('electron', () => ({
  app: { isPackaged: false }, BrowserWindow: class {}, session: {}, shell: { openExternal: edges.open },
  powerMonitor: { on: vi.fn(), off: vi.fn() }, powerSaveBlocker: { start: () => 1, stop: vi.fn(), isStarted: () => false },
}));
vi.mock('./company-fix', async original => {
  const real = await original<typeof CompanyFixModule>();
  const done = async () => ({ ok: true, code: 0, output: '', seconds: 1 });
  return { ...real, companyFix: (options: Parameters<typeof real.companyFix>[0]) =>
    real.companyFix({ ...options, transport: { file: edges.origin }, commands: { setup: done, test: done } }) };
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8',
  env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
const gitlab = { kind: 'gitlab', name: 'gitlab', origin: 'https://git.corp.test/', projects: ['shop/checkout'],
  token: '${secret:company.gitlab.token}' } as Extract<ServiceConnection, { kind: 'gitlab' }>;
const event = normalizeIssue({ id: '7', shortId: 'CHECKOUT-7', project: { slug: 'checkout' }, level: 'error', status: 'unresolved',
  title: 'TypeError: total is undefined', firstSeen: '2026-12-20T09:00:00Z', lastSeen: '2026-12-20T09:00:00Z' },
'https://sentry.corp.test/organizations/acme/issues/7/');
const user = 'a'.repeat(64);
const quiet = async (): Promise<never> => { throw new Error('Not expected'); };

let home: string, folder: string, db: Storage, core: Awaited<ReturnType<typeof createProcesses>>;
let accept: (event: RoutedEvent) => string, signedIn: string | undefined, config: ReturnType<typeof createConfigService>;
let logs: ReturnType<typeof createSessionLogger>, memories: ReturnType<typeof processMemories>;
const executions = new Map<string, { workflowId: string; status: string }>();
const develop = vi.fn();
const mergeRequest = vi.fn(), post = vi.fn();
let tamper = false;
// S8-10: what an observation reads, what the person typed in the chat and what they are told.
const site = { url: '', body: '', status: 200, server: undefined as Server | undefined };
/** A signed-in page, a repository and whether its code leaves this computer. */
const behind = { text: '', closed: true };
const attention = vi.fn(), decided = vi.fn<(conversation: string, decision: Decision) => void>(), picked = vi.fn(), said: string[] = [];
/** What GitLab's Commits API does with an approved change: one commit on a new branch from `start`. */
async function commit(input: CompanyCommit) {
  const copy = join(folder, 'gitlab-' + randomUUID());
  git(folder, 'clone', '-q', edges.origin, copy);
  git(copy, 'checkout', '-q', '-b', input.branch, input.start);
  for (const action of input.actions) {
    if (action.action === 'chmod') chmodSync(join(copy, action.file_path), 0o755);
    else if (action.action !== 'delete') writeFileSync(join(copy, action.file_path), Buffer.from(action.content, 'base64'));
  }
  if (tamper) writeFileSync(join(copy, 'extra.ts'), 'late\n');
  git(copy, 'add', '--all');
  git(copy, 'commit', '-q', '-m', input.message + '\n\nFlow-Delivery: ' + input.key);
  git(copy, 'push', '-q', 'origin', input.branch);
  return git(copy, 'rev-parse', 'HEAD').trim();
}

const api = {
  port: 4234, resume: vi.fn(async () => {}),
  async request(method: string, path: string) {
    if (path === 'workflows' && method === 'POST') return { id: 'w' + ++installed, active: false };
    const active = /^workflows\/(w\d+)\/activate$/.exec(path);
    if (active) return { id: active[1], active: true };
    const execution = /^executions\/(\d+)$/.exec(path);
    if (execution) return { id: execution[1], ...executions.get(execution[1]!) };
    return { data: [] };
  },
  async webhook() {
    const executionId = String(executions.size + 1);
    executions.set(executionId, { workflowId: 'w' + installed, status: 'running' });
    return { executionId };
  },
};
let installed = 0;

async function step(runId: string, kind: StepKind) {
  const { port, token } = core.engine.bridge!;
  const executionId = String(executions.size);
  const pauses = kind === 'approval' || kind === 'permission';
  const response = await fetch('http://127.0.0.1:' + port + '/v1/step', { method: 'POST', headers: { 'content-type': 'application/json', 'x-flow-node': token },
    body: JSON.stringify({ runId, executionId, kind, ...(pauses && { resumeUrl: 'http://127.0.0.1:4234/webhook-waiting/' + executionId + '?signature=' + 'b'.repeat(64) }) }) });
  return response.ok ? await response.json() as { outcome: string } : { outcome: 'refused ' + response.status };
}

beforeEach(async () => {
  for (const [name, value] of Object.entries({ QA_MAIL: undefined, TEST_TRANSCRIPT: '', QA_REPLAY: false })) vi.stubGlobal(name, value);
  executions.clear();
  installed = 0;
  develop.mockReset();
  edges.open.mockClear();
  tamper = false;
  post.mockReset().mockResolvedValue('9001');
  mergeRequest.mockReset().mockImplementation(async (input: CompanyMergeRequest) =>
    ({ iid: 18, title: input.title, url: 'https://git.corp.test/shop/checkout/-/merge_requests/18' }));
  for (const spy of [attention, decided, picked]) spy.mockReset();
  Object.assign(site, { body: '<title>Сборка 12</title><p>Идёт</p>', status: 200, server: createServer((_request, response) => {
    response.writeHead(site.status, { 'content-type': 'text/html; charset=utf-8' }).end(site.body);
  }) });
  said.length = 0;
  await new Promise<void>(done => site.server!.listen(0, '127.0.0.1', done));
  site.url = 'http://127.0.0.1:' + (site.server!.address() as AddressInfo).port + '/build';
  signedIn = user;
  home = realpathSync(mkdtempSync(join(tmpdir(), 'flow-live-core-')));
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'flow-live-git-')));
  edges.origin = join(folder, 'origin.git');
  git(folder, 'init', '-q', '--bare', '--initial-branch=main', edges.origin);
  const author = join(folder, 'author');
  git(folder, 'clone', '-q', edges.origin, author);
  writeFileSync(join(author, 'total.ts'), 'export const total = (items: number[]) => items.reduce((a, b) => a + b);\n');
  git(author, 'add', '.');
  git(author, 'commit', '-q', '-m', 'Base');
  git(author, 'push', '-q', 'origin', 'main');
  // The folder tree is what the app itself creates, nothing more.
  config = createConfigService(home, vi.fn());
  db = await openStorage(home, { mode: 'live', authorizeDelivery: authorizeCompanyDelivery, migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  db.companyConnections.save(gitlab, null);
  db.companyConnections.save({ kind: 'sentry', name: 'sentry', origin: 'https://sentry.corp.test/', organization: 'acme',
    projects: ['checkout'], token: '${secret:company.sentry.token}' }, null);
  const redactor = createRedactor();
  logs = createSessionLogger(home, { redactor });
  const account = { owner: () => signedIn, sessionId: () => signedIn && 'session', checkWatch: quiet, communicationQuestion: quiet,
    wrote: () => said, decided };
  memories = processMemories(home, db, account, redactor, logs, vi.fn());
  const company = { start: (next: typeof accept) => { accept = next; }, gitlab: () => ({ connection: gitlab, authorization: async () => 'Basic x', commit, mergeRequest }),
    jira: () => db.companyConnections.get('jira') && { connection: jira, comment: post },
    polled: () => ['sentry'], enable: vi.fn(), disable: vi.fn(), interval: vi.fn() } as unknown as CompanySources;
  const fix = async (task: WorkflowTask) => {
    develop(task);
    const answer = { threadId: randomUUID(), model: task.model! };
    if (task.role === 'reviewer') return { ...answer, outcome: 'accept' as const, report: 'Причина устранена.',
      reviewed: createHash('sha256').update(reviewPayload(task.runId, task.round, task.evidence!)).digest('hex') };
    writeFileSync(join(home, 'workspace', 'worktrees', task.runId, 'total.ts'),
      'export const total = (items: number[]) => items.reduce((a, b) => a + b, 0);\n');
    return { ...answer, outcome: 'fix' as const, report: 'Сумма начиналась без нуля.' };
  };
  const agent = (task: WorkflowTask) => memories.execute(task.runId, task.role, context => fix({ ...task, context }));
  core = await createProcesses(db, logs, vi.fn(), redactor, home, agent, quiet, quiet as never, quiet, () => undefined, vi.fn(), quiet, vi.fn(),
    account as never, vi.fn(), memories, undefined, undefined, company, undefined,
    { connections: () => db.companyConnections.list().flatMap(({ connection }) => connection.kind === 'jaeger' ? [connection] : []),
      read: async (connection, tool, input) => readObservability(connection, recordedObservability().transport, tool, input) }, undefined, undefined,
    { home, looks: () => false, program: () => 'ask', choices: () => [], readable: () => [{ name: 'ext_jira__get_issue', server: 'jira', tool: 'get_issue' }], attention, window: () => ({}) as never, dialog: () => ({ showOpenDialog: picked }),
      reader: observationReader({ browser: { proxied: async () => false, page: async url => ({ title: 'Премии', text: behind.text, password: false, url }), api: () => quiet }, tool: quiet, path: localPaths(home), app: quiet,
        repository: async () => ({ title: 'pay-api, ветка main', text: behind.text, facts: { commit: behind.text } }), perimeter: async () => behind.closed, mask: text => text }) });
  await core.engine.onReady(api as unknown as N8nApi);
});
afterEach(async () => {
  await core.close();
  await new Promise(done => site.server!.close(done));
  await config.close();
  await logs.close();
  db.close();
  for (const path of [home, folder]) rmSync(path, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

function repository(patch: { perimeter?: boolean } = {}) {
  const list = core.handlers['repos.list']!({ generation: 1 }) as { epoch: number; targets: { id: string; remote: string }[]; projects: { item: { revision: number } }[] };
  const target = list.targets[0]!;
  const expected = list.projects[0]?.item.revision ?? null;
  return core.handlers[expected === null ? 'repos.add' : 'repos.update']!({ generation: 1, epoch: list.epoch, expected, item: { id: target.id, remote: target.remote,
    source: 'clone', perimeter: false, enabled: true, defaultBranch: 'main', setup: '', test: 'pnpm test', links: { sentryProject: 'checkout' },
    agents: ['developer', 'reviewer'], workflows: ['sentry-fix'], ...patch } } as never);
}
function rule() {
  return core.handlers['rules.save']!({ id: 'company-errors', revision: 0, source: 'sentry', project: 'checkout', eventType: 'issue.created', state: 'unresolved',
    workflowId: 'sentry-fix', priority: 5, windowMinutes: 60, inbox: 'direct', enabled: true } as never);
}

it('offers the built-in process outside the test profile once the engine is ready', () => {
  expect(core.handlers['workflows.list']!()).toEqual([expect.objectContaining({ id: 'sentry-fix', state: 'active' })]);
  expect((core.handlers['workflows.builtin']!() as unknown[]).length).toBeGreaterThan(5);
});

it('takes a company error through the developer, the reviewer and the approval card to the person who is signed in', async () => {
  repository();
  rule();
  accept(event);
  const [run] = core.handlers['runs.list']!() as { id: string; workflowId: string }[];
  expect(run?.workflowId).toBe('sentry-fix');
  const id = run!.id;
  for (const target of [{ kind: 'repo' as const, key: 'checkout' }, { kind: 'topic' as const, title: 'Оплата' }])
    expect(memories.handlers['memory.add']!({ generation: 1, target, text: 'Скидку считает только total.ts.' })).toMatchObject({ ok: true });
  for (const kind of ['checkout', 'develop', 'review'] as const) expect(await step(id, kind)).toMatchObject({ outcome: 'next' });
  expect(develop.mock.calls.map(([task]) => [task.role, task.scope.repository, task.issue.shortId]))
    .toEqual([['developer', 'checkout', 'CHECKOUT-7'], ['reviewer', 'checkout', 'CHECKOUT-7']]);
  // Both read the notes of their repository, and nothing of the person's own matters (S8-09).
  expect(develop.mock.calls.map(([task]) => (task as WorkflowTask).context?.map(({ scope }) => scope))).toEqual(Array(2).fill([{ kind: 'repo', key: 'checkout' }]));
  // Computer use is not ready here, so the interface check is skipped.
  expect(await step(id, 'permission')).toMatchObject({ outcome: 'skipped' });
  expect(await step(id, 'verify')).toMatchObject({ outcome: 'skipped' });
  expect(await step(id, 'approval')).toMatchObject({ outcome: 'next' });
  executions.get('1')!.status = 'waiting';
  await vi.waitFor(() => expect(db.runs.get(id).status).toBe('waiting'), { timeout: 3000 });
  const [card] = core.handlers['inbox.list']!({}) as { id: string; version: number; digest: string; content: { diff: string } }[];
  expect(card!.content.diff).toContain('+export const total');
  signedIn = 'b'.repeat(64);
  expect(core.handlers['inbox.list']!({})).toEqual([]);
  signedIn = user;
  await core.handlers['inbox.decide']!({ id: card!.id, version: card!.version, digest: card!.digest, decision: 'reject' });
  await vi.waitFor(() => expect(api.resume).toHaveBeenCalled());
  executions.get('1')!.status = 'running';
  expect(await step(id, 'decision')).toMatchObject({ outcome: 'rejected' });
  expect(await step(id, 'cleanup')).toMatchObject({ outcome: 'next' });
  expect(existsSync(join(home, 'workspace', 'worktrees', id))).toBe(false);
});

/** A company error up to the card that waits for the person. */
async function reviewed() {
  repository();
  rule();
  accept(event);
  const { id } = db.runs.list()[0]!;
  for (const kind of ['checkout', 'develop', 'review', 'permission', 'verify', 'approval'] as const) await step(id, kind);
  executions.get('1')!.status = 'waiting';
  await vi.waitFor(() => expect(db.runs.get(id).status).toBe('waiting'), { timeout: 3000 });
  const [card] = core.handlers['inbox.list']!({}) as { id: string; version: number; digest: string; content: { target: object } }[];
  const approve = async () => {
    await core.handlers['inbox.decide']!({ id: card!.id, version: card!.version, digest: card!.digest, decision: 'approve' });
    await vi.waitFor(() => expect(api.resume).toHaveBeenCalled());
    executions.get('1')!.status = 'running';
    expect(await step(id, 'decision')).toMatchObject({ outcome: 'approved' });
  };
  return { id, card: card!, approve };
}
const delivered = (id: string) => core.handlers['runs.get']!(id) as { delivery?: { stage: string; commit: string; mr?: object; text?: string } };

it('sends the approved change to GitLab, opens the merge request and prepares the reply', async () => {
  const { id, card, approve } = await reviewed();
  expect(card.content.target).toEqual({ repository: 'shop/checkout', branch: 'flow/fix-' + id, base: 'main' });
  expect(git(edges.origin, 'branch', '--list', 'flow/*').trim()).toBe('');
  await approve();
  expect(await step(id, 'publish')).toMatchObject({ outcome: 'next' });
  const sha = git(edges.origin, 'rev-parse', 'flow/fix-' + id).trim();
  expect(git(edges.origin, 'show', sha + ':total.ts')).toContain('a + b, 0)');
  expect(git(edges.origin, 'log', '-1', '--format=%B', sha)).toMatch(new RegExp('^Исправление CHECKOUT-7: TypeError: total is undefined\\n\\nFlow-Delivery: ' + id + ':[0-9a-f]{40}'));
  expect(mergeRequest).toHaveBeenCalledTimes(1);
  expect(mergeRequest.mock.calls[0]![0]).toMatchObject({ project: 'shop/checkout', branch: 'flow/fix-' + id, base: 'main', sha,
    title: 'Исправление CHECKOUT-7: TypeError: total is undefined', description: expect.stringContaining('Сумма начиналась без нуля.') });
  expect(await step(id, 'draft')).toMatchObject({ outcome: 'next' });
  expect(await step(id, 'cleanup')).toMatchObject({ outcome: 'next' });
  expect(delivered(id).delivery).toMatchObject({ stage: 'draft', commit: sha, mr: { iid: 18 },
    text: expect.stringMatching(/^Исправили ошибку CHECKOUT-7[^]+merge_requests\/18$/) });
  expect(core.handlers['inbox.drafts']!()).toHaveLength(1);
  await core.handlers['runs.openMergeRequest']!(id);
  expect(edges.open).toHaveBeenCalledWith('https://git.corp.test/shop/checkout/-/merge_requests/18');
  signedIn = 'b'.repeat(64);
  expect(core.handlers['inbox.drafts']!()).toEqual([]);
});

it('opens no merge request when GitLab holds other files than the approved ones', async () => {
  const { id, approve } = await reviewed();
  await approve();
  tamper = true;
  expect(await step(id, 'publish')).toMatchObject({ outcome: expect.stringContaining('refused') });
  expect(mergeRequest).not.toHaveBeenCalled();
  expect(delivered(id).delivery).toBeUndefined();
  expect(db.runs.get(id).status).toBe('failed');
});

it('sends nothing without an approval, after a rejection of access and when GitLab refuses', async () => {
  const { id, approve } = await reviewed();
  expect(await step(id, 'publish')).toMatchObject({ outcome: expect.stringContaining('refused') });
  expect(git(edges.origin, 'branch', '--list', 'flow/*').trim()).toBe('');
  await approve();
  mergeRequest.mockRejectedValue(new WriteRefused('permissions'));
  expect(await step(id, 'publish')).toMatchObject({ outcome: expect.stringContaining('refused') });
  expect(delivered(id).delivery).toMatchObject({ stage: 'push' });
  expect(core.handlers['inbox.drafts']!()).toEqual([]);
  await expect(core.handlers['runs.openMergeRequest']!(id)).rejects.toThrow('No merge request');
});

it.each([
  ['went back into the perimeter', { perimeter: true }], ['got another default branch', { defaultBranch: 'release' }],
])('sends nothing when the repository %s after the approval', async (_name, patch) => {
  const { id, approve } = await reviewed();
  await approve();
  const saved = db.repos.list()[0]!;
  const { revision, ...config } = saved;
  db.repos.save({ ...config, ...patch }, revision, db.access.epoch());
  expect(await step(id, 'publish')).toMatchObject({ outcome: expect.stringContaining('refused') });
  expect(git(edges.origin, 'branch', '--list', 'flow/*').trim()).toBe('');
});

it('does not start a run for an error without a linked repository, and stops one whose code went back into the perimeter', async () => {
  rule();
  accept(event);
  expect(core.handlers['runs.list']!()).toEqual([]);
  repository();
  const other = normalizeIssue({ id: '8', shortId: 'CHECKOUT-8', project: { slug: 'checkout' }, level: 'error', status: 'unresolved',
    title: 'RangeError: total', firstSeen: '2026-12-20T10:00:00Z', lastSeen: '2026-12-20T10:00:00Z' }, 'https://sentry.corp.test/organizations/acme/issues/8/');
  accept(other);
  const [run] = db.runs.list();
  expect(await step(run!.id, 'checkout')).toMatchObject({ outcome: 'next' });
  repository({ perimeter: true });
  expect(db.runs.get(run!.id).status).toBe('cancelled');
  expect(develop).not.toHaveBeenCalled();
});

it('gives a process step its notes when the event project shares its name with a repository inside the perimeter', async () => {
  repository({ perimeter: true });
  const { run } = db.runs.enqueue('engine-check', { ...event, source: 'manual', eventType: undefined, issue: undefined, externalId: undefined });
  const work = vi.fn(async () => ({ threadId: randomUUID() }));
  await memories.execute(run.id, 'analyst', work);
  expect(work).toHaveBeenCalledWith();
});

const jira = { kind: 'jira', name: 'jira', origin: 'https://jira.corp.test/', projects: ['PAY'],
  auth: { scheme: 'bearer', token: '${secret:company.jira.token}' } } as Extract<ServiceConnection, { kind: 'jira' }>;

// S8-10: observations outside the test profile. Everything is real but the network, which is this computer, and Codex.
type Item = { id: string; revision: number; status: string; error: string | null; last: { title: string } | null };
type Found = { id: string; version: number; digest: string; status: string; hit: { title: string; summary: string; kind: string; trouble?: string } };
const ask = <T>(channel: string, input: object = {}) => core.handlers[channel as 'watches.list']!({ generation: 1, ...input } as never) as T;
const found = () => ask<Found[]>('inbox.watches').map(card => card.hit);
const observe = (patch: object = {}) => ask<Promise<{ ok: boolean; reason?: string; item?: Item }>>('watches.observe', { input: { version: 2, title: 'Сборка',
  subject: { kind: 'page', url: site.url, login: false }, rule: { kind: 'contains', text: 'Готово' }, everyMinutes: 5, repeat: false, action: { kind: 'notify' }, ...patch } });

it('refuses the observations of the former connections', () => {
  const old = issueStatusWatch('pay', 'PAY-12', 'Gotovo');
  expect(() => ask('watches.create', { input: old })).toThrow('Unavailable object');
  expect(ask('watches.list')).toEqual([]);
});

it('reads a pasted address, waits for its change and tells the person once', async () => {
  site.body = '<title>Сборка 12</title><p>Идёт</p>';
  const probe = await ask<Promise<object>>('watches.probe', { subject: { kind: 'page', url: site.url, login: false }, rule: { kind: 'contains', text: 'Готово' } });
  expect(probe).toMatchObject({ ok: true, title: 'Сборка 12', start: expect.stringContaining('Идёт'), holds: false, restless: false });
  const { item } = await observe() as { item: Item };
  await vi.waitFor(() => expect(ask<Item[]>('watches.list')[0]!.last).toMatchObject({ title: 'Сборка 12' }));
  await ask('watches.check', { id: item.id });
  expect(found()).toEqual([]);
  site.body = '<title>Сборка 12</title><p>Готово</p>';
  expect(await ask('watches.check', { id: item.id })).toMatchObject({ ok: true, item: { status: 'triggered' } });
  expect(found()).toEqual([expect.objectContaining({ title: 'Сборка', kind: 'page' })]);
  // One card, counted once at the icon in the menu bar, and gone from there when it is read.
  expect(core.watchesWaiting()).toBe(1);
  const [card] = ask<Found[]>('inbox.watches');
  expect(attention).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: card!.id, title: 'Сборка' }));
  await ask('inbox.decideWatch', { input: { id: card!.id, version: card!.version, digest: card!.digest, decision: 'read' } });
  expect(core.watchesWaiting()).toBe(0);
  signedIn = 'b'.repeat(64);
  expect(ask('watches.list')).toEqual([]);
});

it('says why an address cannot be read, and refuses what may not be observed', async () => {
  site.status = 401;
  expect(await ask('watches.probe', { subject: { kind: 'page', url: site.url, login: false } })).toEqual({ ok: false, reason: 'signin' });
  expect(await observe({ subject: { kind: 'app', bundle: 'com.apple.Notes', name: 'Заметки' }, everyMinutes: 60 })).toEqual({ ok: false, reason: 'protected' });
  expect(await observe({ subject: { kind: 'path', pick: randomUUID(), shown: '~/a.txt', type: 'file' } })).toEqual({ ok: false, reason: 'pick' });
  expect(await observe({ subject: { kind: 'repository', folder: randomUUID(), node: 'a'.repeat(32), name: 'pay' }, rule: { kind: 'words', text: 'готов к выпуску' } }))
    .toEqual({ ok: false, reason: 'perimeter' });
  expect(await observe({ action: { kind: 'run', id: 'nothing', version: { revision: 1, digest: 'a'.repeat(64) } } })).toEqual({ ok: false, reason: 'stale' });
  expect(await observe({ expiresAt: new Date(Date.now() - 1000).toISOString() })).toEqual({ ok: false, reason: 'late' });
  expect(ask('watches.list')).toEqual([]);
});

it('follows a file the person chose, and never one of its own folder', async () => {
  const file = join(folder, 'report.txt');
  writeFileSync(file, 'черновик');
  picked.mockResolvedValueOnce({ canceled: false, filePaths: [join(home, 'flow.db')] }).mockResolvedValueOnce({ canceled: false, filePaths: [file] });
  expect(await ask('watches.pick', { type: 'file' })).toEqual({ refused: 'flow' });
  const pick = await ask<Promise<{ pick: string; shown: string; type: 'file' }>>('watches.pick', { type: 'file' });
  expect(pick).toMatchObject({ type: 'file', shown: expect.stringContaining('report.txt') });
  const { item } = await observe({ subject: { kind: 'path', ...pick }, rule: { kind: 'changed' } }) as { item: Item };
  await vi.waitFor(() => expect(ask<Item[]>('watches.list')[0]!.last).toMatchObject({ title: 'report.txt' }));
  writeFileSync(file, 'готово');
  await ask('watches.check', { id: item.id });
  expect(found()).toEqual([expect.objectContaining({ kind: 'path' })]);
});

const conversation = randomUUID();
async function tool(name: 'watch_create' | 'watch_update' | 'watch_cancel' | 'watch_list' | 'watch_get' | 'watch_check', args: object, talk = conversation) {
  const operation = (core.tools as ToolCatalog)[name]!;
  const subject = { role: 'chat' as const, area: 'personal' as const, account: user, session: randomUUID(), threadId: randomUUID(), conversation: talk };
  return await operation.run(operation.parse(args as never), { subject, signal: new AbortController().signal, decision: 'allow', check() {} }) as Record<string, unknown>;
}
const requests = () => ask<{ id: string; version: number; digest: string; status: string; proposal: { own?: true } }[]>('inbox.watchRequests').filter(card => card.status === 'pending');
const answer = (decision: 'approve' | 'reject') => { const { id, version, digest } = requests()[0]!; return ask<{ status: string }>('inbox.decideWatchRequest', { input: { id, version, digest, decision } }); };

it('lets the chat propose an observation; the card starts it and the conversation goes on', async () => {
  const proposal = { title: 'Сборка 12', link: site.url, rule: { kind: 'contains', text: 'Готово' } };
  // An address of this computer is the person's to name. The agent is told so, and nothing is asked.
  expect(await tool('watch_create', proposal)).toEqual({ refused: expect.stringContaining('сам') });
  said.push('Следи за ' + site.url + ', пожалуйста');
  const { cardId } = await tool('watch_create', proposal);
  expect(await tool('watch_create', proposal)).toEqual({ cardId, status: 'waiting' });
  expect(core.watchesWaiting()).toBe(1);
  expect(ask('watches.list')).toEqual([]);
  expect(answer('approve').status).toBe('approved');
  expect(decided).toHaveBeenCalledExactlyOnceWith(conversation, expect.objectContaining({ go: true, text: expect.stringContaining(String(cardId)) }));
  await vi.waitFor(() => expect(ask<Item[]>('watches.list')[0]).toMatchObject({ id: cardId, last: { title: 'Сборка 12' } }));
  expect(await tool('watch_list', {})).toMatchObject({ count: 1, items: [{ id: cardId, link: site.url, condition: 'появится текст «Готово»' }] });

  await tool('watch_update', { id: cardId, patch: { revision: 1, rule: { kind: 'changed' } } });
  expect(answer('reject').status).toBe('rejected');
  expect(decided.mock.lastCall).toEqual([conversation, expect.not.objectContaining({ go: true })]);
  await tool('watch_cancel', { id: cardId, revision: 1 });
  expect(answer('approve').status).toBe('approved');
  expect(ask<Item[]>('watches.list')[0]).toMatchObject({ status: 'cancelled' });
  // Nothing of what the agent wrote is spoken to it as if it were the person's.
  for (const [, { text }] of decided.mock.calls) expect(text).not.toContain('Сборка 12');
});

const everything = async (id: string, talk?: typeof conversation) => [((await tool('watch_list', {}, talk)).items as object[])[0]!, await tool('watch_get', { id }, talk), await tool('watch_check', { id }, talk)];
it('tells a chat when a chosen file changed, and nothing of the file', async () => {
  const file = join(folder, 'report.txt');
  writeFileSync(file, 'черновик');
  picked.mockResolvedValueOnce({ canceled: false, filePaths: [file] });
  const pick = await ask<Promise<object>>('watches.pick', { type: 'file' });
  const { item } = await observe({ title: 'Отчёт по премиям', subject: { kind: 'path', ...pick }, rule: { kind: 'contains', text: 'готово' }, repeat: true }) as { item: Item };
  await ask('watches.check', { id: item.id });
  writeFileSync(file, 'почти черновик');
  await ask('watches.check', { id: item.id });
  for (const answer of await everything(item.id)) {
    expect(answer).toMatchObject({ id: item.id, kind: 'path', status: 'waiting', changedAt: expect.any(String), checkedAt: expect.any(String), note: expect.stringContaining('«Наблюдения»') });
    expect(JSON.stringify(answer)).not.toMatch(/черновик|report|премиям|готово/);
  }
});
it('tells a chat nothing of a repository whose code stays inside, and marks the text of an open one', async () => {
  behind.text = 'Секретный коммит';
  behind.closed = true;
  const { item } = await observe({ title: 'Ветка pay-api', subject: { kind: 'repository', folder: randomUUID(), node: 'a'.repeat(32), name: 'pay-api', branch: 'main' }, rule: { kind: 'changed' }, repeat: true }) as { item: Item };
  await ask('watches.check', { id: item.id });
  for (const answer of await everything(item.id)) {
    expect(answer).toMatchObject({ kind: 'repository', status: 'waiting', changedAt: null });
    expect(JSON.stringify(answer)).not.toMatch(/коммит|pay|main/);
  }
  behind.closed = false;
  const [listed, got] = await everything(item.id);
  expect(listed).toMatchObject({ untrusted: true, last: { title: 'pay-api, ветка main' } });
  expect(got).toMatchObject({ untrusted: true, readings: [{ start: 'Секретный коммит' }] });
});
it('shows a signed-in page only to the chat that proposed it', async () => {
  behind.text = 'Премия 100';
  said.push(site.url);
  const { cardId } = await tool('watch_create', { title: 'Премии', link: site.url, login: true, rule: { kind: 'changed' }, everyMinutes: 60 }) as { cardId: string };
  expect((await answer('approve')).status).toBe('approved');
  await vi.waitFor(() => expect(ask<Item[]>('watches.list')[0]!.last).toMatchObject({ title: 'Премии' }));
  expect((await everything(cardId))[1]).toMatchObject({ untrusted: true, readings: [{ start: 'Премия 100' }] });
  for (const other of await everything(cardId, randomUUID())) expect(JSON.stringify(other)).not.toMatch(/Преми|127\.0\.0\.1/);
});

it('explains to the agent what it may not observe', async () => {
  const rule = { kind: 'changed' };
  for (const [args, words] of [
    [{ link: 'https://site.example/?token=abcdef', rule }, 'ключ'], [{ link: 'ftp://site.example/', rule }, 'полный адрес'],
    [{ link: 'https://10.0.0.5/wiki', rule }, 'сам'], [{ link: 'https://grafana.example/d/abc?orgId=1', rule }, 'один график'],
    [{ link: 'https://site.example/', rule: { kind: 'status', fact: 'state', is: 'open' } }, 'только у запросов'],
    [{ link: 'https://github.com/o/r/pull/1', rule: { kind: 'status', fact: 'status', is: 'open' } }, 'state, review'], [{ link: 'https://site.example/', rule, everyMinutes: 1 }, 'не чаще'],
    [{ tool: { name: 'ext_jira__create_issue', arguments: {} }, rule }, 'только читать'],
    [{ link: 'https://site.example/', rule, action: { kind: 'run', id: 'nothing', version: { revision: 1, digest: 'a'.repeat(64) } } }, 'опубликованную'],
  ] as const) expect(await tool('watch_create', { title: 'Проверка', ...args })).toEqual({ refused: expect.stringContaining(words) });
  expect(requests()).toEqual([]);
});

// S6-17.4b: the merge request in a comment of a Jira issue, after a decision of its own.
type Card = { id: string; version: number; digest: string; status: string; issue: string; comment: string; reason?: string };
const comments = () => core.handlers['inbox.comments']!({ generation: 1 }) as Card[];
const decide = (card: Card, patch: object) => core.handlers['inbox.decideComment']!({ generation: 1, id: card.id, version: card.version, digest: card.digest, ...patch } as never);
async function commented() {
  db.companyConnections.save(jira, null);
  const { id, approve } = await reviewed();
  await approve();
  for (const kind of ['publish', 'draft', 'cleanup'] as const) await step(id, kind);
  return core.handlers['inbox.proposeComment']!({ generation: 1, runId: id, issue: 'PAY-12' }) as Card;
}

it('comments on a Jira issue only after the person approved the edited text', async () => {
  const card = await commented();
  expect(card).toMatchObject({ status: 'pending', issue: 'PAY-12', comment: expect.stringContaining('merge_requests/18') });
  expect(() => decide(card, { decision: 'edit', issue: 'HR-1', comment: 'Готово' })).toThrow('Unavailable issue');
  decide(card, { decision: 'edit', issue: 'PAY-13', comment: 'Исправили, проверьте.' });
  expect(post).not.toHaveBeenCalled();
  expect(() => decide(card, { decision: 'approve' })).toThrow('Stale comment');
  signedIn = 'b'.repeat(64);
  expect(comments()).toEqual([]);
  signedIn = user;
  decide(comments()[0]!, { decision: 'approve' });
  await vi.waitFor(() => expect(comments()[0]!.status).toBe('approved'));
  expect(post).toHaveBeenCalledTimes(1);
  expect(post.mock.calls[0]![0]).toMatchObject({ issue: 'PAY-13', body: 'Исправили, проверьте.' });
});

it('keeps a comment Jira refused for another attempt with the same key, and a new key after an edit', async () => {
  const card = await commented();
  post.mockRejectedValue(new WriteRefused('unreachable'));
  decide(card, { decision: 'approve' });
  await vi.waitFor(() => expect(comments()[0]).toMatchObject({ status: 'failed', reason: 'unreachable' }));
  decide(comments()[0]!, { decision: 'approve' });
  await vi.waitFor(() => expect(comments()[0]!.status).toBe('failed'));
  expect(post.mock.calls[0]![0].key).toBe(post.mock.calls[1]![0].key);
  decide(comments()[0]!, { decision: 'edit', issue: 'PAY-12', comment: 'Другой текст' });
  decide(comments()[0]!, { decision: 'approve' });
  await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(3));
  expect(post.mock.calls[2]![0].key).not.toBe(post.mock.calls[0]![0].key);
});

it('proposes no comment without a merge request or outside the projects of the Jira connection', async () => {
  const { id } = await reviewed();
  expect(() => core.handlers['inbox.proposeComment']!({ generation: 1, runId: id, issue: 'PAY-12' })).toThrow('No merge request');
  expect(comments()).toEqual([]);
});

// S6-17.3e4: the gateway's tools on the real catalog, watches and notes outside the test profile.
const call = async (name: keyof typeof core.tools, args: object, subject: object, decision: 'allow' | 'ask' = 'allow') =>
  await core.tools[name]!.run(core.tools[name]!.parse(args as Record<string, unknown>), { decision, signal: new AbortController().signal, check: () => {},
    subject: { session: 'session', account: user, threadId: randomUUID(), ...subject } } as never);
const chatting = { role: 'chat' };

it('offers the process, run, note and observation tools outside the test profile', async () => {
  expect(Object.keys(core.tools)).toEqual(expect.arrayContaining(['workflow_list', 'workflow_create', 'workflow_test', 'workflow_publish',
    'node_search', 'execution_list', 'workflow_run', 'memory_search', 'memory_propose', 'watch_create', 'watch_list']));
  const graph = companySummaryGraph('night-errors', 'sentry', 'checkout');
  expect(await call('workflow_create', { graph }, chatting)).toMatchObject({ id: 'night-errors', revision: 1 });
  expect(await call('workflow_validate', { graph }, chatting)).toMatchObject({ limited: true });
  expect(JSON.stringify(await call('workflow_list', {}, chatting))).toContain('night-errors');
  const access = core.handlers['settings.access']!() as AccessSettings;
  expect(access.tools.find(item => item.role === 'chat' && item.name === 'workflow_create')).toMatchObject({ effective: 'allow' });
});

it('keeps observations to the chat of the person', async () => {
  await expect(call('watch_list', {}, chatting)).rejects.toThrow();
  await expect(call('watch_list', {}, { role: 'analyst', runId: randomUUID(), conversation })).rejects.toThrow();
  await expect(call('watch_list', {}, { ...chatting, area: 'personal', conversation, account: 'b'.repeat(64) })).rejects.toThrow();
  expect(await call('watch_list', {}, { ...chatting, area: 'personal', conversation })).toEqual({ items: [], count: 0 });
});

it('lets a chat read a company trace, and tells it the services of the connection', async () => {
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  expect(await call('trace_get', { connection: 'traces', traceId }, chatting)).toEqual({ error: 'connection', available: [] });
  db.companyConnections.save({ kind: 'jaeger', name: 'traces', origin: 'https://jaeger.corp.test/', services: ['checkout'], limits: defaultObservabilityLimits }, null);
  expect(await call('trace_get', { connection: 'traces', traceId }, chatting)).toMatchObject({ connection: 'traces', traceId });
  expect(companyFacts(db)).toContain('{"name":"traces","kind":"jaeger","services":["checkout"]}');
  const { tools } = core.handlers['settings.access']!() as AccessSettings;
  const effective = (role: string, name: string) => tools.find(item => item.role === role && item.name === name)!.effective;
  expect(effective('chat', 'trace_get')).toBe('allow');
  expect(effective('assistant', 'trace_get')).toBe('deny');
});

it('gives a running step its notes, without code when its thread is sealed', async () => {
  const graph = companySummaryGraph('digest', 'sentry', 'checkout');
  const { revision, digest } = await call('workflow_create', { graph }, chatting) as { revision: number; digest: string };
  db.graphs.apply('digest', { revision, digest }, 'active');
  const scope = { kind: 'agent', key: 'analyst' } as const, { library } = memories.session();
  library.change(scope, library.snapshot(scope).revision, 'm-total', { id: 'm-total', scope, category: 'lesson', by: 'user',
    text: 'Сумма без начального значения падает: `items.reduce(add)`', source: { kind: 'file', id: 'total', internal: false, external: 'unknown' },
    pinned: true, expiresAt: null, confirmedAt: '2026-12-01T00:00:00.000Z', confirmedBy: 'user' });
  const { run } = db.runs.enqueue('digest', { source: 'manual', project: 'checkout', title: 'Проверка', time: new Date().toISOString(), key: randomUUID() }, 0, { revision, digest });
  const subject = { role: 'analyst', workflowId: 'digest', runId: run.id };
  await expect(call('memory_search', { query: 'сумма' }, subject)).rejects.toThrow();
  db.runs.claim(2, ['digest']);
  db.runs.begin(run.id, 'agent', 'analyst');
  const found = JSON.stringify(await call('memory_search', { query: 'сумма' }, subject));
  expect(found).toContain('Сумма без начального значения');
  expect(found).not.toContain('reduce');
  repository();
  const { revision: stored, ...item } = db.repos.list()[0]!;
  db.repos.save({ ...item, workflows: ['digest'] }, stored, db.access.epoch());
  expect(JSON.stringify(await call('memory_search', { query: 'сумма' }, subject))).toContain('reduce');
  await expect(call('memory_search', { query: 'сумма' }, { ...subject, role: 'reviewer' })).rejects.toThrow();
});

// S8-09: the event of a company process names a project of Sentry or Jira, never a repository.
async function analysing() {
  const graph = companySummaryGraph('digest', 'sentry', 'checkout');
  const { revision, digest } = await call('workflow_create', { graph }, chatting) as { revision: number; digest: string };
  db.graphs.apply('digest', { revision, digest }, 'active');
  const { run } = db.runs.enqueue('digest', { source: 'manual', project: 'payments', title: 'Проверка оплаты', time: new Date().toISOString(), key: randomUUID() }, 0, { revision, digest });
  db.runs.claim(2, ['digest']);
  return { run, step: db.runs.begin(run.id, 'agent', 'analyst'), subject: { role: 'analyst', workflowId: 'digest', runId: run.id } };
}
function linked(patch: { perimeter?: boolean } = {}) {
  repository(patch);
  const { revision, ...item } = db.repos.list()[0]!;
  db.repos.save({ ...item, workflows: ['digest'] }, revision, db.access.epoch());
}
const lesson = { kind: 'workflow', category: 'lesson', text: 'Ошибки оплаты приходят парами.', reason: 'Видно по двум событиям.' };
function fromStep(run: string, step: string, text: string) {
  db.runs.complete(step, { summary: text });
  return memories.session().suggest({ generation: 1, origin: { kind: 'step', run, step }, text });
}

it('keeps notes of a run whose event names no repository', async () => {
  const { run, step, subject } = await analysing();
  expect(await call('memory_propose', lesson, subject, 'ask')).toEqual({ status: 'received' });
  expect(await call('memory_propose', { ...lesson, kind: 'repo' }, subject, 'ask')).toEqual({ status: 'refused', reason: 'repository' });
  expect(await fromStep(run.id, step.id, 'Оплата падает на пустой сумме.')).toBe('pending');
  const cards = memories.session().cards().map(({ proposal }) => proposal);
  expect(cards.map(({ text }) => text).sort()).toEqual(['Оплата падает на пустой сумме.', lesson.text]);
  for (const { scope, source } of cards) expect([scope, source.repo]).toEqual([{ kind: 'workflow', key: 'digest' }, undefined]);
});

it('marks a note with the repository linked to the process, and keeps none while its code stays here', async () => {
  const { run, step, subject } = await analysing();
  linked();
  expect(await call('memory_propose', { ...lesson, kind: 'repo' }, subject, 'ask')).toEqual({ status: 'received' });
  expect(memories.session().cards()[0]!.proposal).toMatchObject({ scope: { kind: 'repo', key: 'checkout' }, source: { repo: 'checkout' } });
  linked({ perimeter: true });
  expect(await call('memory_propose', { ...lesson, text: 'Другой вывод.' }, subject, 'ask')).toEqual({ status: 'refused', reason: 'repository' });
  expect(await fromStep(run.id, step.id, 'Оплата падает на пустой сумме.')).toBe('closed');
  expect(memories.session().cards()).toEqual([]);
});

it('gives a run the notes of the repository linked to its process, until its code stays here', async () => {
  const { run } = await analysing();
  linked();
  const scope = { kind: 'repo', key: 'checkout' } as const, { library } = memories.session();
  library.change(scope, null, 'm-tests', { id: 'm-tests', scope, category: 'fact', by: 'user', text: 'Тесты оплаты запускает `pnpm test:pay`.',
    source: { kind: 'chat', id: 'manual', internal: false, external: 'unknown' }, pinned: false, expiresAt: null, confirmedAt: '2026-12-01T00:00:00.000Z', confirmedBy: 'user' });
  const work = vi.fn<(notes?: MemoryPacket) => Promise<{ threadId: string }>>(async () => ({ threadId: randomUUID() }));
  await memories.execute(run.id, 'analyst', work);
  expect(work.mock.calls[0]![0]?.map(note => note.id)).toEqual(['m-tests']);
  await expect(memories.execute(run.id, 'analyst', async () => {
    linked({ perimeter: true });
    return { threadId: randomUUID() };
  })).rejects.toThrow('Memory access expired');
  await memories.execute(run.id, 'analyst', work);
  expect(work).toHaveBeenLastCalledWith();
});

it('stops the tools of a step once its source is switched off', async () => {
  const graph = companySummaryGraph('digest', 'sentry', 'checkout');
  const { revision, digest } = await call('workflow_create', { graph }, chatting) as { revision: number; digest: string };
  db.graphs.apply('digest', { revision, digest }, 'active');
  const { run } = db.runs.enqueue('digest', { source: 'manual', project: 'checkout', title: 'Проверка', time: new Date().toISOString(), key: randomUUID() }, 0, { revision, digest });
  db.runs.claim(2, ['digest']);
  db.runs.begin(run.id, 'agent', 'analyst');
  const subject = { session: 'session', account: user, threadId: randomUUID(), role: 'analyst' as const, workflowId: 'digest', runId: run.id };
  expect(authorizedStep(home, db, subject).run.id).toBe(run.id);
  db.access.change({ kind: 'domain', source: 'sentry', enabled: false, epoch: db.access.epoch() }, localProject);
  expect(() => authorizedStep(home, db, subject)).toThrow();
});

it('tells a live chat the names of connections and open repositories, never addresses or perimeter code', () => {
  repository();
  expect(JSON.parse(companyFacts(db))).toEqual({ connections: [{ name: 'gitlab', kind: 'gitlab', projects: ['shop/checkout'] },
    { name: 'sentry', kind: 'sentry', projects: ['checkout'] }], repositories: ['checkout'] });
  repository({ perimeter: true });
  expect(companyFacts(db)).toContain('"repositories":[]');
  expect(companyFacts(db)).not.toMatch(/https|secret/);
});
