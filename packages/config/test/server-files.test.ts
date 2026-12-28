import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { RemoteServer, ServerDeclaration } from '@flow/shared';
import { prepareHome } from '../src/home.js';
import { findProgram, launchFolder, readServerSources, serverDigest, serverFiles, serverTarget, serverVariables } from '../src/index.js';

let home: string;
beforeEach(() => { home = realpathSync(mkdtempSync(join(tmpdir(), 'flow-servers-'))); prepareHome(home); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });
const write = (name: string, text: string) => { writeFileSync(join(home, 'mcp', name), text); };
const read = () => readServerSources(home, value => value.includes('hidden-value'));
const source = (name: string) => read().entries.find(entry => entry.name === name)!;
const text = (path: string) => readFileSync(join(home, path), 'utf8');

it('says what is wrong with a file and keeps the others', () => {
  write('good.toml', '[mcp_servers.good]\nurl = "https://example.invalid/mcp"\n');
  write('key.toml', '[mcp_servers.key]\ncommand = "npx"\nenv = { API_KEY = "hidden-value" }\n');
  write('two.toml', '[mcp_servers.a]\ncommand = "a"\n[mcp_servers.b]\ncommand = "b"\n');
  write('broken.toml', '[mcp_servers.a]\n\ncommand = "a\n');
  const { entries, errors } = read();
  expect(entries.map(entry => entry.name)).toEqual(['good']);
  expect(errors).toEqual([
    { path: 'mcp/broken.toml', line: 3, retained: false, message: 'Проверьте запись TOML: файл не читается.' },
    { path: 'mcp/key.toml', line: 1, retained: false, message: 'В переменной «API_KEY» записан ключ. Замените его на "${secret:API_KEY}" и введите ключ в «Потоке».' },
    { path: 'mcp/two.toml', line: 1, retained: false, message: 'В файле должен быть один раздел [mcp_servers.имя].' },
  ]);
  expect(JSON.stringify(errors)).not.toContain('hidden-value');
});

it('binds a confirmation to the meaning of a file and not to the way it is written', () => {
  write('docs.toml', '[mcp_servers.docs]\ncommand = "npx"\nargs = ["docs"]\nenv = { A = "1", B = "2" }\n');
  const before = source('docs'), digest = serverDigest(before);
  // An editor that writes a new file and renames it, with comments, another order and another time limit.
  write('.docs.new', '# mine\n[mcp_servers.docs]\nenabled = true\nstartup_timeout_sec = 90\nargs = ["docs"]\ncommand = "npx"\n[mcp_servers.docs.env]\nB = "2"\nA = "1"\n');
  renameSync(join(home, 'mcp/.docs.new'), join(home, 'mcp/docs.toml'));
  expect(serverDigest(source('docs'))).toBe(digest);
  expect(source('docs').fingerprint).not.toBe(before.fingerprint);
  for (const change of ['args = ["docs", "--write"]', 'args = ["docs"]\ncwd = "/srv"', 'args = ["docs"]\ndisabled_tools = ["a"]']) {
    write('docs.toml', '[mcp_servers.docs]\ncommand = "npx"\n' + change + '\nenv = { A = "1", B = "2" }\n');
    expect(serverDigest(source('docs')), change).not.toBe(digest);
  }
});

it('writes one private file for a server and replaces only the version it knew', () => {
  const files = serverFiles(home);
  const value: ServerDeclaration = { command: 'npx', args: ['-y', 'docs "quoted"'], env: { KEY: '${secret:KEY}', NAME: 'строка' }, cwd: undefined };
  expect(files.save('Docs Server', value)).toBe('mcp/docs-server.toml');
  expect(statSync(join(home, 'mcp/docs-server.toml')).mode & 0o777).toBe(0o600);
  expect(source('Docs Server').value).toEqual({ command: 'npx', args: ['-y', 'docs "quoted"'], env: { KEY: '${secret:KEY}', NAME: 'строка' } });
  expect(files.save('docs/server', { url: 'https://example.invalid/mcp' })).toBe('mcp/docs-server-2.toml');
  expect(files.save('Задачи', { url: 'https://example.invalid/mcp' })).toBe('mcp/server.toml');
  const old = source('Docs Server');
  expect(files.save('Docs Server', { url: 'https://example.invalid/new' }, old)).toBe('mcp/docs-server.toml');
  expect(() => files.save('Docs Server', value, old)).toThrow('Changed server file');
  expect(() => { files.remove(old); }).toThrow('Changed server file');
  expect(() => files.save('Docs', { command: 'npx', env: { API_KEY: 'plain' } })).toThrow('Invalid server');
  files.remove(source('Docs Server'));
  expect(readdirSync(join(home, 'mcp')).sort()).toEqual(['docs-server-2.toml', 'server.toml']);
});

it('switches a copied block on and adds a key without losing the comments of the person', () => {
  const files = serverFiles(home);
  write('docs.toml', '# enabled = false is only a note\n[mcp_servers.docs] # ours\nurl = "https://example.invalid/mcp" # main\nenabled = false # for now\n');
  files.enable(source('docs'));
  expect(text('mcp/docs.toml')).toBe('# enabled = false is only a note\n[mcp_servers.docs] # ours\nurl = "https://example.invalid/mcp" # main\nenabled = true # for now\n');
  const value: RemoteServer = { ...source('docs').value as RemoteServer, http_headers: { Authorization: 'Bearer ${secret:key}' } };
  files.header(source('docs'), value);
  expect(text('mcp/docs.toml')).toBe('# enabled = false is only a note\n[mcp_servers.docs] # ours\nurl = "https://example.invalid/mcp" # main\n' +
    'http_headers = { "Authorization" = "Bearer ${secret:key}" }\nenabled = true # for now\n');
  expect(source('docs').value).toEqual(value);
  // An edit that would not give the same declaration is not used: the file is written as a whole.
  write('inline.toml', 'mcp_servers = { inline = { url = "https://example.invalid/mcp", enabled = false } }\n');
  files.enable(source('inline'));
  files.header(source('inline'), { ...source('inline').value as RemoteServer, http_headers: { 'X-Key': '${secret:key}' } });
  expect(source('inline').value).toEqual({ url: 'https://example.invalid/mcp', enabled: true, http_headers: { 'X-Key': '${secret:key}' } });
});

it('does not write through a link or into another folder', () => {
  const files = serverFiles(home);
  const outside = join(home, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'real.toml'), '[mcp_servers.docs]\ncommand = "docs"\n');
  linkSync(join(outside, 'real.toml'), join(home, 'mcp/docs.toml'));
  expect(read().entries).toEqual([]);
  renameSync(join(home, 'mcp'), join(home, 'mcp-old'));
  symlinkSync(outside, join(home, 'mcp'));
  expect(() => files.save('new', { command: 'docs' })).toThrow('Unsafe directory');
  expect(readdirSync(outside)).toEqual(['real.toml']);
});

it('fills keys in only for the target and passes a program the variables of the person', () => {
  const base = { home: '/Users/sample', env: { PATH: '/opt/bin', LANG: 'ru_RU.UTF-8', HOME: '/flow', SECRET_OF_FLOW: 'no' } };
  const keys = new Map([['KEY', 'one'], ['TOKEN', 'two'], ['jira', 'three']]);
  const local: ServerDeclaration = { command: 'docs', args: ['a'], env: { KEY: '${secret:KEY}', LANG: 'en' }, env_vars: ['TOKEN', 'PATH'], cwd: '~/work' };
  expect(serverTarget(local, keys, base)).toEqual({ transport: 'stdio', command: 'docs', args: ['a'], cwd: '/Users/sample/work',
    env: { HOME: '/Users/sample', PATH: '/opt/bin', LANG: 'en', TOKEN: 'two', KEY: 'one' } });
  expect(serverVariables(local)).toEqual(['KEY', 'LANG', 'TOKEN', 'PATH']);
  expect(launchFolder({ command: 'docs' }, base.home)).toBe(base.home);
  const remote: ServerDeclaration = { url: 'https://example.invalid/mcp', bearer_token_env_var: 'KEY', http_headers: { 'X-Team': 'core', 'X-Key': 'Token ${secret:TOKEN}' }, env_http_headers: { 'X-Raw': 'TOKEN' } };
  expect(serverTarget(remote, keys, base, 'record')).toEqual({ transport: 'http', url: 'https://example.invalid/mcp', session: 'record',
    headers: { Authorization: 'Bearer one', 'X-Team': 'core', 'X-Key': 'Token two', 'X-Raw': 'two' } });
  expect(serverTarget({ url: 'https://example.invalid', flow: { token: '${secret:jira}' } }, keys, base)).toMatchObject({ headers: { Authorization: 'Bearer three' } });
  expect(serverTarget({ url: 'https://example.invalid', flow: { token: '${secret:jira}', header: 'x-litellm-api-key', header_scheme: 'raw' } }, keys, base))
    .toMatchObject({ headers: { 'x-litellm-api-key': 'three' } });
  expect(() => serverTarget(remote, new Map(), base)).toThrow('Missing key');
});

it('finds a program as the terminal of the person does, without a shell', () => {
  const bin = join(home, 'workspace/bin');
  mkdirSync(join(bin, 'folder'), { recursive: true });
  writeFileSync(join(bin, 'docs'), '#!/bin/sh\n');
  chmodSync(join(bin, 'docs'), 0o755);
  writeFileSync(join(bin, 'plain'), '');
  expect(findProgram('docs', '/nowhere:' + bin, '/')).toBe(join(bin, 'docs'));
  expect(findProgram('./docs', '', bin)).toBe(join(bin, 'docs'));
  expect(findProgram(join(bin, 'docs'), '', '/')).toBe(join(bin, 'docs'));
  for (const name of ['plain', 'folder', 'missing', 'docs; ls']) expect(findProgram(name, bin, '/')).toBeUndefined();
  // A relative folder of PATH would depend on where the application was started.
  expect(findProgram('docs', '.:' + bin.slice(1), bin)).toBeUndefined();
});
