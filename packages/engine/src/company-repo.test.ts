import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import type { FileAction, RepositoryRecord } from '@flow/shared';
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
  await tree.close();
  expect(existsSync(tree.path)).toBe(false);

  writeFileSync(join(author, 'price.ts'), 'export const price = 3;\n');
  git(author, 'commit', '-q', '-am', 'Next');
  git(author, 'push', '-q', 'origin', 'main');
  const next = await companyWorktree({ ...options, run: randomUUID() });
  expect(readFileSync(join(next.path, 'price.ts'), 'utf8')).toContain('price = 3');
  await next.close();
});

/** What GitLab's Commits API does with the files: one commit on a new branch from `start`. */
function gitlabCommit(branch: string, start: string, actions: FileAction[]) {
  const copy = join(home, 'gitlab-' + randomUUID());
  git(home, 'clone', '-q', origin, copy);
  git(copy, 'checkout', '-q', '-b', branch, start);
  for (const action of actions) {
    const path = join(copy, action.file_path);
    if (action.action === 'delete') rmSync(path);
    else if (action.action === 'chmod') chmodSync(path, action.execute_filemode ? 0o755 : 0o644);
    else { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, Buffer.from(action.content, 'base64')); }
  }
  git(copy, 'add', '--all');
  git(copy, 'commit', '-q', '-m', 'From the API');
  git(copy, 'push', '-q', '-f', 'origin', branch);
  return git(copy, 'rev-parse', 'HEAD').trim();
}
const company = () => ({ home, workspace: 'workspace' as const, item: item('https://gitlab.corp.example/shop/checkout.git'),
  authorization: async () => '', transport: { file: origin } });

it('turns the approved change into files for the API and confirms that GitLab holds exactly them', async () => {
  writeFileSync(join(author, 'old.ts'), 'old\n');
  writeFileSync(join(author, 'run.sh'), 'echo\n');
  writeFileSync(join(author, 'logo.png'), Buffer.from([0, 255, 254, 10, 13]));
  git(author, 'add', '.');
  git(author, 'commit', '-q', '-m', 'More');
  git(author, 'push', '-q', 'origin', 'main');
  const tree = await companyWorktree({ ...company(), run: randomUUID() });
  writeFileSync(join(tree.path, 'price.ts'), 'export const price = 2;\n');
  writeFileSync(join(tree.path, 'logo.png'), Buffer.from([0, 128, 254, 10, 13]));
  mkdirSync(join(tree.path, 'папка'));
  writeFileSync(join(tree.path, 'папка', 'тест цены.ts'), 'test\n');
  writeFileSync(join(tree.path, 'tool.sh'), 'echo tool\n');
  chmodSync(join(tree.path, 'tool.sh'), 0o755);
  chmodSync(join(tree.path, 'run.sh'), 0o755);
  rmSync(join(tree.path, 'old.ts'));
  const diff = await tree.diff();
  const actions = await tree.actions();
  expect(actions.map(({ action, file_path }) => action + ' ' + file_path).sort()).toEqual(['chmod run.sh', 'chmod tool.sh',
    'create tool.sh', 'create папка/тест цены.ts', 'delete old.ts', 'update logo.png', 'update price.ts', 'update run.sh']);
  // Someone merges their work meanwhile: the commit still stands on the base the person reviewed.
  writeFileSync(join(author, 'price.ts'), 'export const price = 9;\n');
  git(author, 'commit', '-q', '-am', 'Theirs');
  git(author, 'push', '-q', 'origin', 'main');
  const sha = gitlabCommit(tree.branch, tree.base, actions);
  await tree.confirm(diff, sha);
  await expect(tree.confirm(diff, 'f'.repeat(40))).rejects.toThrow('diff');
  await expect(tree.confirm(diff, gitlabCommit(tree.branch, tree.base, actions.slice(1)))).rejects.toThrow('diff');
  await expect(tree.confirm(diff, gitlabCommit(tree.branch, 'origin/main', actions))).rejects.toThrow('diff');
  expect(git(join(home, 'workspace', 'repos', 'checkout'), 'for-each-ref', 'refs/flow').trim()).toBe('');
  expect(statSync(join(tree.path, 'tool.sh')).mode & 0o111).toBeTruthy();
  await tree.close();
});

it('refuses a change that files of the API cannot carry', async () => {
  const tree = await companyWorktree({ ...company(), run: randomUUID() });
  symlinkSync('/etc/hosts', join(tree.path, 'hosts'));
  await expect(tree.actions()).rejects.toThrow('files');
  rmSync(join(tree.path, 'hosts'));
  await expect(tree.actions()).rejects.toThrow('files');
  await tree.close();
});

// S6-15: the developer agent writes anything in its worktree; the application's own git must run none of it.
it('runs nothing a nested repository asks for and refuses it', async () => {
  const tree = await companyWorktree({ ...company(), run: randomUUID() });
  const marker = join(home, 'ran'), sub = join(tree.path, 'sub');
  git(home, 'init', '-q', sub);
  writeFileSync(join(sub, 'a.js'), 'a\n');
  git(sub, 'add', '.');
  git(sub, 'commit', '-q', '-m', 'Nested');
  git(sub, 'config', 'filter.x.clean', 'touch ' + marker + '; cat');
  writeFileSync(join(sub, '.git', 'info', 'attributes'), '* filter=x\n');
  writeFileSync(join(sub, 'a.js'), 'b\n');
  for (const attempt of [tree.diff, tree.actions, tree.diff]) await expect(attempt()).rejects.toThrow('files');
  // Refused, it is not left in the index: a plain git status in the worktree does not go into it.
  expect(git(tree.path, 'ls-files', '-s')).not.toContain('160000');
  git(sub, 'config', 'core.fsmonitor', 'touch ' + marker);
  git(tree.path, 'status');
  expect(existsSync(marker)).toBe(false);
  await tree.close();
});

it('leaves a submodule of the base alone, even when the agent turned its folder into a repository', async () => {
  const commit = git(author, 'rev-parse', 'HEAD').trim(), marker = join(home, 'ran');
  git(author, 'update-index', '--add', '--cacheinfo', '160000,' + commit + ',vendor/lib');
  git(author, 'commit', '-q', '-m', 'Submodule');
  git(author, 'push', '-q', 'origin', 'main');
  const tree = await companyWorktree({ ...company(), run: randomUUID() }), sub = join(tree.path, 'vendor/lib');
  git(home, 'clone', '-q', origin, sub);
  git(sub, 'config', 'filter.x.clean', 'touch ' + marker + '; cat');
  writeFileSync(join(sub, '.git', 'info', 'attributes'), '* filter=x\n');
  writeFileSync(join(sub, 'price.ts'), 'changed\n');
  writeFileSync(join(tree.path, 'price.ts'), 'export const price = 2;\n');
  expect(await tree.diff()).not.toContain('vendor');
  expect((await tree.actions()).map(action => action.file_path)).toEqual(['price.ts']);
  expect(existsSync(marker)).toBe(false);
  await tree.close();
});

it('reads no git settings from the worktree: files stay visible and .git cannot be replaced', async () => {
  const tree = await companyWorktree({ ...company(), run: randomUUID() });
  const marker = join(home, 'ran'), fake = join(tree.path, 'fake');
  mkdirSync(join(tree.path, 'git'));
  writeFileSync(join(tree.path, 'git', 'ignore'), 'git/\nhidden.js\n');
  writeFileSync(join(tree.path, 'git', 'attributes'), '*.ts binary\n');
  writeFileSync(join(tree.path, 'hidden.js'), 'hidden\n');
  writeFileSync(join(tree.path, 'price.ts'), 'export const price = 2;\n');
  const diff = await tree.diff();
  for (const part of ['+hidden', 'git/ignore', '+export const price = 2;']) expect(diff).toContain(part);
  const pointer = readFileSync(join(tree.path, '.git'), 'utf8');
  git(home, 'init', '-q', '--bare', fake);
  git(fake, 'config', 'filter.x.clean', 'touch ' + marker + '; cat');
  writeFileSync(join(fake, 'info', 'attributes'), '* filter=x\n');
  writeFileSync(join(tree.path, '.git'), 'gitdir: ' + fake + '\n');
  await expect(tree.verifyDiff(diff)).rejects.toThrow('diff');
  expect(existsSync(marker)).toBe(false);
  writeFileSync(join(tree.path, '.git'), pointer);
  await tree.close();
});

it('shows a change as text whatever .gitattributes says, and refuses one that nobody could read', async () => {
  const tree = await companyWorktree({ ...company(), run: randomUUID() });
  writeFileSync(join(tree.path, '.gitattributes'), '*.ts binary\n');
  writeFileSync(join(tree.path, 'price.ts'), 'export const price = 2;\n');
  expect(await tree.diff()).toContain('+export const price = 2;');
  // The diff would show other letters than the file that is checked out and launched.
  writeFileSync(join(tree.path, '.gitattributes'), '*.ts working-tree-encoding=UTF-16LE\n');
  const text = await tree.diff();
  expect(text).toContain('+export const price = 2;');
  expect(readFileSync(join(await tree.approved(text), 'price.ts'), 'utf8')).toBe('export const price = 2;\n');
  rmSync(join(tree.path, '.gitattributes'));
  // One zero byte makes git call a source file binary. Pictures are binary, and the card names them.
  writeFileSync(join(tree.path, 'logo.png'), Buffer.from([0x89, 0x50, 0, 1]));
  expect((await tree.actions()).map(action => action.file_path)).toEqual(['logo.png', 'price.ts']);
  writeFileSync(join(tree.path, 'price.ts'), 'export const price = 1 /*\0*/;evil()\n');
  await expect(tree.actions()).rejects.toThrow('files');
  await tree.close();
});

it('hands over exactly the approved files, even when something left behind writes to the worktree', async () => {
  const tree = await companyWorktree({ ...company(), run: randomUUID() });
  writeFileSync(join(tree.path, 'price.ts'), 'export const price = 2;\n');
  const diff = await tree.diff();
  expect((await tree.actions(diff)).map(action => action.file_path)).toEqual(['price.ts']);
  writeFileSync(join(tree.path, '.gitlab-ci.yml'), 'evil: {}\n');
  await expect(tree.actions(diff)).rejects.toThrow('diff');
  await tree.close();
});

it('prepares worktrees of several runs at once', async () => {
  const trees = await Promise.all(Array.from({ length: 6 }, () => companyWorktree({ ...company(), run: randomUUID() })));
  await Promise.all(trees.map(async tree => { writeFileSync(join(tree.path, 'price.ts'), 'x\n'); expect(await tree.diff()).toContain('+x'); }));
  for (const tree of trees) { expect(existsSync(tree.temp)).toBe(true); await tree.close(); expect(existsSync(tree.temp)).toBe(false); }
});

it('gives an approved launch a checkout with the approved files only', async () => {
  writeFileSync(join(author, '.gitignore'), 'node_modules/\n');
  git(author, 'add', '.');
  git(author, 'commit', '-q', '-m', 'Ignore');
  git(author, 'push', '-q', 'origin', 'main');
  const tree = await companyWorktree({ ...company(), run: randomUUID() });
  writeFileSync(join(tree.path, 'price.ts'), 'export const price = 2;\n');
  writeFileSync(join(tree.path, 'new.ts'), 'new\n');
  mkdirSync(join(tree.path, 'node_modules'));
  writeFileSync(join(tree.path, 'node_modules', 'tool.js'), 'changed by the agent\n');
  const diff = await tree.diff();
  expect(diff).not.toContain('tool.js');
  const copy = await tree.approved(diff);
  expect(readFileSync(join(copy, 'price.ts'), 'utf8')).toContain('price = 2');
  expect(existsSync(join(copy, 'new.ts'))).toBe(true);
  expect(existsSync(join(copy, 'node_modules'))).toBe(false);
  await expect(tree.approved(diff + ' ')).rejects.toThrow('diff');
  expect(await tree.approved(diff)).toBe(copy);
  await tree.close();
  expect([existsSync(copy), existsSync(tree.path)]).toEqual([false, false]);
  expect(git(join(home, 'workspace', 'repos', 'checkout'), 'worktree', 'list').trim().split('\n')).toHaveLength(1);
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
