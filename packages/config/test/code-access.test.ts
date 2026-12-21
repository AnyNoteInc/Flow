import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { codeEnvironment, codeFiles, codeProfileArguments } from '../src/index.js';

let folder: string, user: string, home: string;
const put = (...paths: string[]) => { for (const path of paths) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, ''); } };
beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'flow-code-access-')));
  [user, home] = [join(folder, 'user'), join(folder, 'user', '.flow')];
  put(join(user, '.ssh/id_ed25519'), join(user, '.npmrc'), join(user, 'Documents/plan.txt'), join(user, '.cargo/bin/cargo'), join(user, '.cargo/credentials.toml'),
    join(user, '.nvm/versions/node/v24/bin/node'), join(user, 'tools/bin/task'), join(user, 'tools/token'), join(user, 'odd [name]*'), join(user, 'odd {folder}/secret'),
    join(home, 'flow.db'), join(home, 'state/runtime.db'), join(home, 'state/codex/config.toml'),
    join(home, 'workspace/repos/checkout/.git/config'), join(home, 'workspace/repos/billing/a'), join(home, 'workspace/worktrees/run/a'), join(home, 'workspace/worktrees/run-tmp/a'), join(home, 'workspace/worktrees/other/a'));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));
const allow = () => [join(home, 'workspace/worktrees/run'), join(home, 'workspace/repos/checkout')];
const temp = () => join(home, 'workspace/worktrees/run-tmp');
const files = (write = true) => codeFiles({ home, allow: allow(), ...(write && { temp: temp() }), user, path: join(user, 'tools/bin') + ':/usr/bin:relative' });
const denied = () => Object.entries(files()).filter(([, access]) => access === 'deny').map(([path]) => path);

it('closes everything personal one entry at a time and leaves the build tools, the worktree and its clone', () => {
  const list = denied();
  expect(list).toContain(join(user, 'odd ?folder?/**'));
  for (const path of ['.ssh', '.npmrc', 'Documents', '.cargo/credentials.toml', 'tools/token', 'odd ?name??']) expect(list).toContain(join(user, path));
  for (const path of ['flow.db', 'state', 'workspace/repos/billing', 'workspace/worktrees/other']) expect(list).toContain(join(home, path));
  // No folder on the way to what stays open is closed: Node looks at every parent.
  for (const open of [...allow(), join(user, '.cargo/bin/cargo'), join(user, '.nvm/versions/node/v24/bin/node'), join(user, 'tools/bin/task')])
    for (const path of list) expect(open === path || open.startsWith(path + '/'), path).toBe(false);
});

it('closes the app folder outside the home folder too, and what a link in the home folder leads to', () => {
  const outside = join(folder, 'elsewhere');
  put(join(outside, 'flow.db'), join(outside, 'workspace/worktrees/run/a'));
  expect(codeFiles({ home: outside, allow: [join(outside, 'workspace/worktrees/run')], user, path: '' }))
    .toMatchObject({ [join(outside, 'flow.db')]: 'deny', [home]: 'deny' });
  symlinkSync('/etc', join(user, 'linked'));
  expect(files()).toMatchObject({ [realpathSync('/etc')]: 'deny' });
});

it('lets only a writing thread write, and only in its worktree and its own temporary folder', () => {
  expect(files()).toMatchObject({ ':root': 'read', ':workspace_roots': { '.': 'write' } });
  expect(Object.entries(files()).filter(([, access]) => access === 'write')).toEqual([[temp(), 'write']]);
  expect(codeEnvironment(temp())).toMatchObject({ TMPDIR: temp() });
  const reading = files(false);
  expect(reading).toMatchObject({ ':root': 'read', ':workspace_roots': { '.': 'read' } });
  expect(JSON.stringify(reading)).not.toContain('write');
});

it('refuses a code folder that would open the home folder', () => {
  for (const path of [user, folder]) expect(() => codeFiles({ home, allow: [path], user, path: '' })).toThrow('Unexpected');
});

it('writes the profile for the command line as one TOML value', () => {
  expect(codeProfileArguments({ '/a "b"': 'deny', ':workspace_roots': { '.': 'read' } }))
    .toEqual(['-c', 'permissions.flow-code.filesystem={"/a \\"b\\""="deny",":workspace_roots"={"."="read"}}', '-P', 'flow-code']);
});
