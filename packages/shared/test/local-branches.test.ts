import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { branchPush, chatRoute, gitPath, localBranchName, repositoryBranch, requests, savedCommand } from '../src/index.js';

/** What Git itself says of a branch name. */
const git = (name: string) => {
  try { execFileSync('git', ['check-ref-format', '--branch', name], { stdio: 'pipe' }); return true; } catch { return false; }
};

it('takes the branch names people use, also those the narrow rule of the registry lost (S8-12)', () => {
  const lost = ['feature/#12-fix', 'правка', 'feat/a+b', 'fix/token-refresh', 'codex/s0-08-secret-storage', '_wip', 'user@home/x', 'feat(ui)/list',
    'релиз/2026.12', 'a'.repeat(120), 'R&D', 'x=y', '日本語/修正', "it's"];
  for (const name of lost) {
    expect(localBranchName.safeParse(name).success, name).toBe(true);
    expect(repositoryBranch.safeParse(name).success, name).toBe(false);
    expect(git(name), name).toBe(true);
  }
  for (const name of ['main', 'fix/refund', 'dependabot/npm_and_yarn/zod-4.6.7']) expect(localBranchName.safeParse(name).success, name).toBe(true);
  // A session in such a branch is saved and opened with its name.
  expect(chatRoute.safeParse({ kind: 'branch', branch: '7d1f0c2a-3b4c-4d5e-8f60-718293a4b5c6', name: 'правка/#7', repository: 'api' }).success).toBe(true);
});

it('refuses every name Git refuses, and what would harm the screen or a shell', () => {
  for (const name of ['', 'a b', 'a..b', 'a~1', 'a^', 'a:b', 'a?', 'a*', 'a[1]', 'a\\b', 'a@{1}', '-x', '/a', 'a/', 'a//b', '.a', 'a/.b', 'a.', 'a.lock', 'a.lock/b',
    'a\u0007', 'a\u007f', 'HEAD']) {
    expect(localBranchName.safeParse(name).success, JSON.stringify(name)).toBe(false);
    expect(git(name), JSON.stringify(name)).toBe(false);
  }
  // Git takes these; Flow does not: another name of HEAD, a character that turns the text around or does not show, a command in a prompt, a token, too long.
  for (const name of ['@', 'a\u202eb', 'a\u200bb', 'a\u00a0b', 'a\ud800b', 'x$(id)', 'x`id`', 'glpat-abcdefghijklmnopqrst', 'a'.repeat(201), 'ж'.repeat(130)])
    expect(localBranchName.safeParse(name).success, JSON.stringify(name)).toBe(false);
  // The window may send any name: the core answers with the reason (`refused: 'name'`), not with a rejected request.
  const ref = { generation: 1, folder: '7d1f0c2a-3b4c-4d5e-8f60-718293a4b5c6', node: 'a'.repeat(32) };
  expect(requests['repos.createBranch'].args.safeParse([{ ...ref, name: 'a b', base: 'main' }]).success).toBe(true);
});

it('reads a push card made before the card told what else goes, and keeps it word for word', () => {
  const push = { id: '7d1f0c2a-3b4c-4d5e-8f60-718293a4b5c6', branch: '8e2a1d3b-4c5d-4e6f-9a71-8293a4b5c6d7', repository: 'pay-api', name: 'fix/refund', base: 'main',
    remote: 'https://gitlab.example.com/pay/pay-api.git', commit: 'c'.repeat(40), commits: [{ id: 'c'.repeat(40), subject: 'Учесть сумму' }],
    files: [], total: { commits: 1, files: 0 }, createdAt: '2026-12-25T10:00:00.000Z' };
  // The digest of a card is taken from this text: a default for a new field would make every waiting card invalid.
  expect(JSON.stringify(branchPush.parse(push))).toBe(JSON.stringify(push));
  expect(branchPush.parse({ ...push, hidden: 3, server: 'update' })).toEqual({ ...push, hidden: 3, server: 'update' });
  expect(branchPush.parse({ ...push, hidden: null, server: 'new' }).hidden).toBeNull();
});

it('takes a saved command as one line of the person\'s own and a diff path that stays in the repository', () => {
  for (const text of ['pnpm install --frozen-lockfile', 'JAVA_HOME=$(/usr/libexec/java_home -v 21) ./gradlew test | tail -40', 'сделать всё']) expect(savedCommand.safeParse(text).success, text).toBe(true);
  for (const text of ['', '   ', 'a\nb', 'a\u001b[2J', 'x'.repeat(1001)]) expect(savedCommand.safeParse(text).success, JSON.stringify(text)).toBe(false);
  for (const path of ['src/a.ts', 'имя с "кавычками"\t.txt', 'a\\b', '.gitattributes', '-x']) expect(gitPath.safeParse(path).success, path).toBe(true);
  for (const path of ['', '/etc/passwd', '../x', 'a/../b', 'a//b', '.git/config', 'sub/.GIT/config', 'a\0b']) expect(gitPath.safeParse(path).success, path).toBe(false);
});
