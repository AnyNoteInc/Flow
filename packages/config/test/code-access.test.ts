import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { closedFolders, codeEnvironment, codeFiles, codeProfileArguments } from '../src/index.js';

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

it('closes a crowded folder by how its names begin, and nothing on the way to what stays open (S8-15)', () => {
  put(...Array.from({ length: 3000 }, (_, i) => join(user, 'tools', 'x' + i, 'a')), ...['.hidden', 'b', 'bi', 'bin2', 'binary', 'b[1]'].map(name => join(user, 'tools', name)));
  const tools = denied().filter(path => path.startsWith(join(user, 'tools')));
  expect(tools.length).toBeLessThan(40);
  const closed = (path: string) => tools.some(rule => new RegExp('^' + rule.replace(/[.+^$()|]/g, '\\$&').replaceAll('?', '[^/]')
    .replace(/\*\*|\*/g, any => any === '**' ? '.+' : '[^/]*') + '$').test(path) || path.startsWith(rule + '/'));
  for (const name of ['token', '.hidden', 'x0', 'x2999/a', 'b', 'bi', 'bin2', 'binary', 'b[1]', 'to-come']) expect(closed(join(user, 'tools', name)), name).toBe(true);
  for (const name of ['', 'bin', 'bin/task', 'bin/new']) expect(closed(join(user, 'tools', name)), name).toBe(false);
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

it('closes the person\'s folders of repositories outside the home folder (S7-10)', () => {
  const code = join(folder, 'srv', 'code [team]');
  put(join(code, 'pay-api/src/a.java'));
  const rules = codeFiles({ home, allow: allow(), temp: temp(), user, path: '', closed: [code, join(folder, 'gone'), join(user, 'Documents')] });
  expect(rules).toMatchObject({ [join(folder, 'srv', 'code ?team?')]: 'deny', [join(folder, 'srv', 'code ?team?/**')]: 'deny' });
  expect(Object.keys(rules).some(path => path.includes('gone'))).toBe(false);
  // A folder that holds what the thread works in stays open: its entries are closed one by one, as the home folder's.
  const around = codeFiles({ home, allow: allow(), user, path: '', closed: [folder] });
  expect(around[folder]).toBeUndefined();
  expect(around).toMatchObject({ [join(folder, 'srv')]: 'deny' });
  // One that holds a PATH entry is closed around it; one inside a build tool's folder is closed whole.
  put(join(folder, 'opt/work/bin/tool'), join(folder, 'opt/work/client/a.go'), join(user, '.cargo/git/acme/main.rs'), join(folder, 'opt/x/bin/tool'));
  const tools = codeFiles({ home, allow: allow(), user, path: join(folder, 'opt/work/bin') + ':' + join(folder, 'opt/x/bin'),
    closed: [join(folder, 'opt/work'), join(user, '.cargo/git/acme'), join(user, '.cargo/git'), join(folder, 'opt/x/bin')] });
  expect(tools).toMatchObject({ [join(folder, 'opt/work/client')]: 'deny', [join(user, '.cargo/git/acme')]: 'deny' });
  expect(tools[join(folder, 'opt/work')]).toBeUndefined();
  expect(tools[join(folder, 'opt/work/bin')]).toBeUndefined();
  // One that is a tool's folder or a PATH entry itself is closed whole too.
  expect(tools).toMatchObject({ [join(user, '.cargo/git')]: 'deny', [join(folder, 'opt/x/bin')]: 'deny' });
  // Repositories in the old GOPATH layout are the person's code, not a tool's: closed with the home folder.
  put(join(user, 'go/src/github.com/me/app/main.go'), join(user, 'go/pkg/mod/x'));
  const gopath = codeFiles({ home, allow: allow(), user, path: '' });
  expect(gopath).toMatchObject({ [join(user, 'go/src')]: 'deny' });
  expect(gopath[join(user, 'go/pkg')]).toBeUndefined();
});

it('names in the rules only the folders the home folder does not close already (S7-10)', () => {
  put(join(user, '.cargo/git/acme/main.rs'), join(user, 'go/src/app/main.go'), join(folder, 'srv/code/a'));
  expect(closedFolders([join(user, 'Documents'), join(user, 'go/src/app'), join(user, '.cargo/git/acme'), join(user, '.cargo/git'), join(folder, 'srv/code'),
    join(user, 'tools/bin/x')], { user, path: join(user, 'tools/bin') }))
    .toEqual([join(user, '.cargo/git/acme'), join(user, '.cargo/git'), join(folder, 'srv/code'), join(user, 'tools/bin/x')]);
});
