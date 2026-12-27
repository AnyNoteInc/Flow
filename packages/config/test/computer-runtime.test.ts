import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parse } from 'smol-toml';
import { chatFiles, computerSettings, computerSignatureArgs, createComputerRuntime } from '../src/index.js';

const chatgpt = '/Applications/ChatGPT.app', codex = '/Applications/Codex.app';
const files = ['Contents/Info.plist', 'Contents/_CodeSignature/CodeResources', ...['bin/node', 'bin/node_repl', 'lib/node_modules/@oai/cua-repl/bin/cua-repl.mjs',
  'lib/node_modules/@oai/sky/Codex Computer Use.app/Contents/Info.plist'].map(file => join('Contents/Resources/cua_node', file))];
let root: string;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'flow-computer-'))); });
afterEach(() => { vi.useRealTimers(); rmSync(root, { recursive: true, force: true }); });
function install(bundle: string) {
  for (const file of files) { mkdirSync(dirname(join(root + bundle, file)), { recursive: true }); writeFileSync(join(root + bundle, file), file); }
}
function runtime(platform: NodeJS.Platform = 'darwin') {
  const verify = vi.fn<(bundle: string) => Promise<unknown>>(async () => undefined);
  return { verify, ...createComputerRuntime({ root, platform, verify, version: async bundle => bundle.endsWith('Codex.app') ? '1' : '26.1218' }) };
}

it('says what is missing: macOS, the application, its runtime or its signature', async () => {
  expect(await runtime('linux').find()).toBe('platform');
  const { find, verify } = runtime();
  expect(await find()).toBe('app');
  mkdirSync(root + chatgpt, { recursive: true });
  expect(await find()).toBe('runtime');
  expect(verify).not.toHaveBeenCalled();
  install(chatgpt);
  verify.mockRejectedValueOnce(new Error('sealed resource is missing or invalid'));
  expect(await find()).toBe('signature');
  expect(await find()).toEqual({ bundle: chatgpt, version: '26.1218' });
});

it('checks the signature again only after a change or ten minutes, and shares a check that runs', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  install(chatgpt);
  const { find, verify } = runtime();
  await Promise.all([find(), find()]);
  await find();
  expect(verify).toHaveBeenCalledTimes(1);
  vi.setSystemTime(Date.now() + 601_000);
  await find();
  expect(verify).toHaveBeenCalledTimes(2);
  writeFileSync(join(root + chatgpt, files[4]!), 'another script');
  await find();
  expect(verify).toHaveBeenCalledTimes(3);
});

it('trusts neither a link nor files that changed during the check, and takes the other application then', async () => {
  install(chatgpt);
  install(codex);
  const { find, verify } = runtime();
  verify.mockImplementationOnce(async () => { writeFileSync(join(root + chatgpt, files[2]!), 'an update that runs now'); });
  expect(await find()).toEqual({ bundle: codex, version: '1' });
  renameSync(join(root + chatgpt, files[2]!), join(root, 'node'));
  symlinkSync(join(root, 'node'), join(root + chatgpt, files[2]!));
  expect(await find()).toEqual({ bundle: codex, version: '1' });
  expect(verify).toHaveBeenLastCalledWith(root + codex);
  rmSync(root + codex, { recursive: true });
  expect(await find()).toBe('runtime');
});

it('asks for the signature of the Codex team itself, not for any valid one', () => {
  const args = computerSignatureArgs(chatgpt);
  expect(args.slice(0, 3)).toEqual(['--verify', '--strict', '--test-requirement']);
  expect(args[3]).toMatch(/^=anchor apple generic and certificate leaf\[field\.1\.2\.840\.113635\.100\.6\.1\.13\] exists/);
  expect(args[3]).toContain('certificate leaf[subject.OU] = "2DC432GLL2" and identifier "com.openai.codex"');
  expect(args.at(-1)).toBe(chatgpt);
});

it('starts the runtime as an MCP server of one app-server, with nothing of the person or of Flow but its own folder', () => {
  const [flag, setting] = computerSettings(chatgpt, '/flow "home"/state/codex', '/codex');
  expect(flag).toBe('-c');
  const { mcp_servers: { cua_repl: server } } = parse(setting!) as { mcp_servers: { cua_repl: { command: string; args: string[]; env: Record<string, string> } } };
  const place = chatgpt + '/Contents/Resources/cua_node';
  expect(server).toMatchObject({ command: place + '/bin/node', args: [place + '/lib/node_modules/@oai/cua-repl/bin/cua-repl.mjs'],
    enabled_tools: ['js', 'js_reset', 'turn_ended'], default_tools_approval_mode: 'approve',
    env: { CUA_REPL_ENABLED_SURFACES: 'computer', CODEX_HOME: '/flow "home"/state/codex', CODEX_CLI_PATH: '/codex' } });
  expect(setting).not.toMatch(/\.codex\/|TOKEN|LEASE/);
});

it('lets the code of the agent read the runtime and the folder of the chat, and nothing in shared temporary folders', () => {
  const { profile, rules } = chatFiles(chatgpt, '/usr/bin');
  expect(profile).toBe('flow-chat');
  expect(rules).toEqual({ ':minimal': 'read', '/System': 'read', [chatgpt + '/Contents/Resources/cua_node']: 'read',
    '/private/tmp': 'deny', '/private/var/tmp': 'deny', '/private/var/folders': 'deny', ':workspace_roots': { '.': 'read' } });
  // Codex refuses a thread whose own folder is closed: a test profile lies in the temporary folder.
  const cwd = join(root, 'chat');
  mkdirSync(cwd);
  const nested = Object.entries(chatFiles(chatgpt, cwd).rules).filter(([, access]) => access === 'deny').map(([path]) => path);
  // Elsewhere the temporary folder is none of the three that macOS shares.
  expect(nested).toHaveLength(process.platform === 'darwin' ? 2 : 3);
  expect(nested.some(path => cwd.startsWith(path + '/'))).toBe(false);
});
