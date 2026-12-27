import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { repositoryConfig, type ServiceConnection } from '@flow/shared';
import { companyFix } from './company-fix';
import { commandWords, sandboxed, testLines } from './repo-commands';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8',
  env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
const gitlab = { kind: 'gitlab', name: 'gitlab', origin: 'https://git.corp.example/', projects: ['shop/checkout'],
  token: '${secret:company.gitlab.token}' } as Extract<ServiceConnection, { kind: 'gitlab' }>;
const item = repositoryConfig.parse({ id: 'checkout', remote: 'https://git.corp.example/shop/checkout.git', source: 'clone', perimeter: false,
  enabled: true, defaultBranch: 'main', setup: 'pnpm install', test: 'pnpm test', links: { sentryProject: 'checkout' },
  agents: ['developer', 'reviewer'], workflows: ['sentry-fix'] });
const event = { source: 'sentry' as const, eventType: 'issue.created', key: 'sentry:7', project: 'checkout', title: 'TypeError: total is undefined',
  time: new Date().toISOString(), level: 'error' as const, issue: { type: 'issue.created' as const, externalId: '7', shortId: 'CHECKOUT-7',
    fingerprint: 'f'.repeat(64), link: 'https://sentry.corp.example/organizations/acme/issues/7/' } };

let home: string, origin: string, db: Storage;
beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'flow-company-fix-')));
  for (const folder of ['state', 'backups']) mkdirSync(join(home, folder));
  origin = join(home, 'origin.git');
  git(home, 'init', '-q', '--bare', '--initial-branch=main', origin);
  const author = join(home, 'author');
  git(home, 'clone', '-q', origin, author);
  writeFileSync(join(author, 'total.ts'), 'export const total = (items: number[]) => items.reduce((a, b) => a + b);\n');
  git(author, 'add', '.');
  git(author, 'commit', '-q', '-m', 'Base');
  git(author, 'push', '-q', 'origin', 'main');
  db = await openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  db.companyConnections.save(gitlab, null);
  db.companyConnections.save({ kind: 'sentry', name: 'sentry', origin: 'https://sentry.corp.example/', organization: 'acme',
    projects: ['checkout'], token: '${secret:company.sentry.token}' }, null);
  db.repos.save(item, null, db.access.epoch());
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

function setup(testResult = { ok: true, code: 0, output: '', seconds: 3 }, onTest?: (cwd: string) => void) {
  const commands = {
    setup: vi.fn(async () => ({ ok: true, code: 0, output: '', seconds: 1 })),
    test: vi.fn(async (_: string, cwd: string) => { onTest?.(cwd); return testResult; }),
  };
  const commit = vi.fn();
  const fix = companyFix({ home, db, redactor: createRedactor(), commands, transport: { file: origin },
    gitlab: () => ({ connection: gitlab, authorization: async () => 'Basic x', commit, mergeRequest: vi.fn() }) });
  return { fix, commands, commit };
}

it('works on the one repository linked to the error, runs setup once and tests after the change', async () => {
  const { fix, commands, commit } = setup();
  const { run } = db.runs.enqueue('sentry-fix', event);
  expect(fix.repository(run)?.id).toBe('checkout');
  expect(fix.repository({ ...run, event: { ...event, project: 'other' } })).toBeUndefined();
  const tree = await fix.worktree(run, 'workspace');
  expect(commands.setup).toHaveBeenCalledWith('pnpm install', tree.path);
  await expect(tree.apply(1)).rejects.toThrow('unchanged');
  await expect(tree.apply(1, { path: 'total.ts', content: 'x' })).rejects.toThrow('patch');
  writeFileSync(join(tree.path, 'total.ts'), 'export const total = (items: number[]) => items.reduce((a, b) => a + b, 0);\n');
  const { diff, tests } = await tree.apply(1);
  expect(diff).toContain('+export const total');
  expect(tests).toEqual(['pnpm test · пройдены за 3 с']);
  expect(commands.test).toHaveBeenCalledWith('pnpm test', tree.path,
    { repository: join(home, 'workspace', 'repos', 'checkout'), temp: tree.path + '-tmp' });
  // S6-15: an approved launch gets the approved files in a checkout of its own, prepared by the approved command.
  const signal = new AbortController().signal;
  const copy = await fix.checkout(run, diff, 'pnpm install --offline', signal);
  expect(copy).not.toBe(tree.path);
  expect(readFileSync(join(copy, 'total.ts'), 'utf8')).toContain(', 0)');
  expect(commands.setup).toHaveBeenLastCalledWith('pnpm install --offline', copy, signal);
  commands.setup.mockResolvedValueOnce({ ok: false, code: 1, output: '', seconds: 1 });
  await expect(fix.checkout(run, diff, 'pnpm install', signal)).rejects.toThrow('setup');
  await expect(fix.checkout(run, diff + ' ', undefined, signal)).rejects.toThrow('diff');
  await tree.verifyDiff(diff);
  // Without the key of an approved delivery nothing is sent.
  await expect(tree.commit(diff)).rejects.toThrow('gitlab');
  // S6-15: a process the tests left behind changes a file after the approval. GitLab gets nothing.
  writeFileSync(join(tree.path, '.gitlab-ci.yml'), 'evil: {}\n');
  await expect(tree.commit(diff, undefined, 'key')).rejects.toThrow('diff');
  expect(commit).not.toHaveBeenCalled();
  rmSync(join(tree.path, '.gitlab-ci.yml'));
  await tree.close();
  expect(existsSync(copy)).toBe(false);
  await expect(fix.checkout(run, diff, undefined, signal)).rejects.toThrow('repository');
});

it('refuses a change the tests rewrote and cleans up a worktree a crash left behind', async () => {
  const { fix } = setup({ ok: false, code: 1, output: 'FAIL total.test.ts\n  expected 6', seconds: 2 },
    cwd => writeFileSync(join(cwd, 'snapshot.txt'), 'new'));
  const { run } = db.runs.enqueue('sentry-fix', event);
  const tree = await fix.worktree(run, 'workspace');
  writeFileSync(join(tree.path, 'total.ts'), 'changed\n');
  await expect(tree.apply(1)).rejects.toThrow('tests');
  await fix.stranded(run);
  expect(existsSync(tree.path)).toBe(false);
  expect(git(join(home, 'workspace', 'repos', 'checkout'), 'branch', '--list', 'flow/fix-*').trim()).toBe('');
});

it('gives a thread the scope, the error and the role model, and nothing for a repository in the perimeter', () => {
  const { fix } = setup();
  const { run } = db.runs.enqueue('sentry-fix', event);
  const task = fix.task({ runId: run.id, threadId: randomUUID(), role: 'developer', round: 1 });
  expect(task).toMatchObject({ scope: { code: true, repository: 'checkout' }, issue: { shortId: 'CHECKOUT-7', title: event.title, level: 'error' } });
  expect(task.model).toBeTruthy();
  db.repos.save({ ...item, perimeter: true }, 1, db.access.epoch());
  expect(fix.repository(run)).toBeUndefined();
  expect(() => fix.task({ runId: run.id, threadId: randomUUID(), role: 'developer', round: 1 })).toThrow('repository');
});

it('passes a saved command as a build tool and its arguments, and reports failures with the last lines', () => {
  expect(commandWords('pnpm run test:unit')).toEqual({ program: 'pnpm', args: ['run', 'test:unit'] });
  expect(() => commandWords('bash test.sh')).toThrow('Unknown build tool');
  expect(() => commandWords('')).toThrow();
  const redactor = createRedactor();
  redactor.protect('hunter2-secret');
  expect(testLines('pnpm test', { ok: false, code: 1, seconds: 4, output: 'a\n\nleaked hunter2-secret\n' + 'x'.repeat(300) }, redactor))
    .toEqual(['pnpm test · не пройдены, код 1', 'a', expect.not.stringContaining('hunter2-secret'), 'x'.repeat(240)]);
});

const codex = join(import.meta.dirname, '..', 'vendor', 'codex', 'bin', 'codex');
it.skipIf(process.platform !== 'darwin' || !existsSync(codex))('runs tests in the Codex sandbox: the worktree only, no network', async () => {
  const outside = join(import.meta.dirname, '..', '.turbo', 'sandbox-' + randomUUID());
  mkdirSync(outside, { recursive: true });
  const server = createServer(socket => socket.end());
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const cwd = mkdtempSync(join(home, 'tree-')), temp = mkdtempSync(join(home, 'temp-'));
    // More neighbours than the sandbox takes rules (S8-15): each stays closed, and the program still starts.
    for (let i = 0; i < 2000; i++) writeFileSync(join(home, 'near-' + i), 'near');
    // The shared temporary folders are read by programs outside the sandbox: a cache planted there would run (S6-15).
    const planted = join('/tmp', 'flow-' + randomUUID());
    const script = 'echo in > inside.txt && echo inside-ok; cat "' + home + '/near-1999" 2>/dev/null || echo near-denied; (echo out > ' + outside + '/x.txt && echo outside-written) 2>/dev/null || echo outside-denied; ' +
      '(nc -z -w 2 127.0.0.1 ' + port + ' && echo network-open) 2>/dev/null || echo network-closed; ' +
      '(echo x > ' + planted + ' && echo shared-written) 2>/dev/null || echo shared-denied; echo "$TMPDIR"; echo x > "$TMPDIR/own" && echo own-ok';
    const result = await sandboxed(codex, join(home, 'state'), cwd, '/bin/sh', ['-c', script], { temp, timeoutMs: 30_000 });
    expect(result.output).toContain('inside-ok');
    expect(result.output).toContain('outside-denied');
    expect(result.output).toContain('near-denied');
    expect(result.output).toContain('network-closed');
    for (const part of ['shared-denied', temp, 'own-ok']) expect(result.output).toContain(part);
    expect(existsSync(planted)).toBe(false);
    expect(existsSync(join(outside, 'x.txt'))).toBe(false);
  } finally { server.close(); rmSync(outside, { recursive: true, force: true }); }
}, 40_000); // Allow the sandbox's own 30 s deadline plus teardown, as in repo-commands.test.ts.

it('builds an Inbox card of a reviewed change that names where an approval sends it', () => {
  const { fix } = setup();
  const { run } = db.runs.enqueue('sentry-fix', event);
  const author = randomUUID(), reviewer = randomUUID();
  const work = { branch: 'flow/fix-' + run.id, round: 2, diff: 'diff --git a/total.ts b/total.ts\n+fixed', tests: ['pnpm test · пройдены за 3 с'],
    report: 'Сумма начиналась без нуля.', review: 'Причина устранена.', proof: { author, reviewer, digest: 'a'.repeat(64) },
    verification: { mode: 'skipped' as const, message: 'Проверка интерфейса пропущена.', screenshots: [] } };
  const content = fix.card(run, work);
  expect(content).toMatchObject({ kind: 'change', issue: 'CHECKOUT-7', project: 'checkout', round: 2, draft: 'Исправили ошибку CHECKOUT-7. Сумма начиналась без нуля.' });
  expect(content).toHaveProperty('target', { repository: 'shop/checkout', branch: 'flow/fix-' + run.id, base: 'main' });
  expect(fix.card(run, work, 'Исправленный черновик')).toMatchObject({ draft: 'Исправленный черновик' });
  expect(() => fix.card(run, { ...work, proof: undefined })).toThrow('repository');
  expect(() => fix.card({ ...run, event: { ...event, project: 'other' } }, work)).toThrow('repository');
});
