import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import type { RepositoryRecord } from '@flow/shared';
import { companyCheckout, companyWorktree } from './company-repo.js';

const openssl = (() => { try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8',
  env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
const item = (remote: string): RepositoryRecord => ({ id: 'checkout', remote, defaultBranch: 'main', source: 'clone', perimeter: false,
  enabled: true, setup: '', test: 'pnpm test', links: {}, agents: ['developer', 'reviewer'], workflows: ['sentry-fix'], revision: 1 });

let home: string, origin: string, author: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'flow-company-repo-')));
  origin = join(home, 'origin.git');
  author = join(home, 'author');
  git(home, 'init', '-q', '--bare', '--initial-branch=main', origin);
  git(home, 'clone', '-q', origin, author);
  writeFileSync(join(author, 'price.ts'), 'export const price = 1;\n');
  git(author, 'add', '.');
  git(author, 'commit', '-q', '-m', 'Base');
  git(author, 'push', '-q', 'origin', 'main');
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

it('works in a worktree of its own and diffs every change against the fetched branch', async () => {
  const options = { home, workspace: 'workspace' as const, item: item('https://gitlab.corp.example/shop/checkout.git'),
    authorization: async () => { throw new Error('No network over file transport'); }, transport: { file: origin } };
  const run = randomUUID();
  const tree = await companyWorktree({ ...options, run });
  expect(tree.path).toBe(join(home, 'workspace', 'worktrees', run));
  expect(git(join(home, 'workspace', 'repos', 'checkout'), 'config', '--get', 'remote.origin.url').trim()).toBe(options.item.remote);
  writeFileSync(join(tree.path, 'price.ts'), 'export const price = 2;\n');
  writeFileSync(join(tree.path, 'price.test.ts'), 'test\n');
  const diff = await tree.diff();
  expect(diff).toContain('+export const price = 2;');
  expect(diff).toContain('price.test.ts');
  await tree.verifyDiff(diff);
  writeFileSync(join(tree.path, 'extra.ts'), 'late\n');
  await expect(tree.verifyDiff(diff)).rejects.toThrow('diff');
  rmSync(join(tree.path, 'extra.ts'));
  const revision = await tree.commit(diff, 'Fix the price');
  expect(revision).toMatch(/^[0-9a-f]{40}$/);
  await tree.close();
  expect(existsSync(tree.path)).toBe(false);

  writeFileSync(join(author, 'price.ts'), 'export const price = 3;\n');
  git(author, 'commit', '-q', '-am', 'Next');
  git(author, 'push', '-q', 'origin', 'main');
  const next = await companyWorktree({ ...options, run: randomUUID() });
  expect(readFileSync(join(next.path, 'price.ts'), 'utf8')).toContain('price = 3');
  await next.close();
});

it('refuses a checkout folder that belongs to another remote', async () => {
  const options = { home, workspace: 'workspace' as const, authorization: async () => '', transport: { file: origin } };
  await companyCheckout({ ...options, item: item('https://gitlab.corp.example/shop/checkout.git') });
  await expect(companyCheckout({ ...options, item: item('https://gitlab.corp.example/other/checkout.git') })).rejects.toThrow('occupied');
  await expect(companyCheckout({ ...options, item: { ...item('https://gitlab.corp.example/shop/checkout.git'), source: 'local' } }))
    .rejects.toThrow('remote');
});

let server: Server | undefined, ca = '', address = '';
const seen: Array<{ url?: string; authorization?: string }> = [];
beforeAll(async () => {
  if (!openssl) return;
  const dir = mkdtempSync(join(tmpdir(), 'flow-git-tls-'));
  const run = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '1', '-subj', '/CN=Flow Test CA');
  run('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=127.0.0.1');
  writeFileSync(join(dir, 'san.ext'), 'subjectAltName=IP:127.0.0.1\n');
  run('x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.pem', '-days', '1', '-extfile', 'san.ext');
  ca = readFileSync(join(dir, 'ca.pem'), 'utf8');
  server = createServer({ key: readFileSync(join(dir, 'server.key')), cert: readFileSync(join(dir, 'server.pem')) }, (request, response) => {
    seen.push({ url: request.url, authorization: request.headers.authorization });
    response.writeHead(302, { location: 'https://' + request.headers.host + '/moved/info/refs?service=git-upload-pack' });
    response.end();
  });
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  address = `https://127.0.0.1:${(server.address() as { port: number }).port}`;
  rmSync(dir, { recursive: true, force: true });
});
afterAll(() => server?.close());

it.skipIf(!openssl)('sends the token only as a header to the GitLab origin, over the company CA, and keeps it out of the checkout', async () => {
  mkdirSync(join(home, 'workspace'), { recursive: true });
  const options = { home, workspace: 'workspace' as const, item: item(address + '/shop/checkout.git'), ca,
    authorization: async () => 'Basic ' + Buffer.from('oauth2:glpat-secret').toString('base64') };
  await expect(companyCheckout(options)).rejects.toThrow('git');
  expect(seen[0]).toEqual({ url: '/shop/checkout.git/info/refs?service=git-upload-pack',
    authorization: 'Basic ' + Buffer.from('oauth2:glpat-secret').toString('base64') });
  expect(seen).toHaveLength(1);
  expect(existsSync(join(home, 'workspace', 'repos', 'checkout'))).toBe(false);
  expect(() => execFileSync('grep', ['-rl', 'glpat-secret', join(home, 'workspace')])).toThrow();
});
