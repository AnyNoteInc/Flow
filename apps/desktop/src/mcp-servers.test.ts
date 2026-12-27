import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { headerSecret, serverDigest, sourceDigest } from '@flow/config';
import type { ServerCard, ServerSave } from '@flow/shared';
import { httpServer, programFile, serverFixture, testTools, type ServerFixture } from './mcp-fixture';

let app: ServerFixture;
beforeEach(async () => { app = await serverFixture(); });
afterEach(() => app.close());

const remote = (url: string, rest = '') => `[mcp_servers.docs]\nurl = "${url}"\n${rest}`;
async function website(options?: Parameters<typeof httpServer>[0]) {
  const server = await httpServer(options);
  onTestFinished(() => server.close());
  return server;
}
const save = (text: string, servers: ServerSave['servers'] = [{ index: 0, name: 'docs' }]) => app.servers.handlers['mcp.save']!({ generation: 7, text, servers });
/** What an agent does with a tool it was given. */
function call(name: string, args: Record<string, unknown>, card: ServerCard = app.card(), check = () => { /* Still allowed. */ }) {
  const tool = app.servers.active(app.user()).find(item => item.card.path === card.path)!.tools.find(item => item.name === name)!;
  return app.servers.call(app.user(), card, tool, args, { signal: new AbortController().signal, check });
}
const search = { query: 'PAY-241' };
const found = { untrustedText: expect.stringContaining('PAY-241') };

it('starts a program only after the person saw the whole command in the system window', async () => {
  const notes = join(app.home, 'notes');
  app.write(programFile('docs', '--notes', notes) + 'env = { LANGUAGE_CODE = "ru" }\n');
  expect(app.card()).toMatchObject({ status: 'new', title: 'docs', name: 'docs', transport: 'stdio', tools: [], folder: app.home, variables: ['LANGUAGE_CODE'] });
  expect(app.servers.active(app.user())).toEqual([]);
  app.state.approve = false;
  expect(await app.act('connect')).toMatchObject({ ok: false, reason: 'declined', directory: { items: [{ status: 'new' }] } });
  const { message, detail } = app.state.questions[0]!;
  expect(message).toContain('docs');
  for (const part of [process.execPath, 'mcp-server.mjs --notes ' + notes, 'Папка: ' + app.home, 'LANGUAGE_CODE=ru']) expect(detail).toContain(part);

  app.state.approve = true;
  const outcome = await app.act('connect');
  expect(outcome).toMatchObject({ ok: true, directory: { items: [{ status: 'on' }] } });
  expect(app.card().tools).toMatchObject([
    { name: 'search', wire: 'search', access: 'read' }, { name: 'add_comment', access: 'write' },
    { name: 'get_issue', wire: 'getIssue', title: 'Прочитать обращение', access: 'unknown' }]);
  expect(await call('search', search)).toMatchObject(found);
  expect(await call('get_issue', { issueKey: 'PAY-241' })).toMatchObject(found);
  await call('add_comment', { target: 'PAY-241', text: 'Проверить' });
  expect(readFileSync(notes, 'utf8')).toBe('{"target":"PAY-241","text":"Проверить"}\n');

  // The next start of the application and «Проверить» ask nothing: it is the same command.
  app.restart();
  expect(app.card()).toMatchObject({ status: 'on', tools: { length: 3 } });
  expect(await call('search', search)).toMatchObject(found);
  expect(await app.act('connect')).toMatchObject({ ok: true });
  expect(app.state.questions).toHaveLength(2);
});

it('asks again when the command changes and stops what ran before', async () => {
  app.write(programFile('docs'));
  await app.act('connect');
  const before = app.card();
  app.write(programFile('docs', '--collection', 'catalog'));
  app.servers.refresh();
  expect(app.card()).toMatchObject({ status: 'changed', tools: [] });
  expect(app.servers.active(app.user())).toEqual([]);
  const tool = { name: 'search', wire: 'search', access: 'read' as const, about: '' };
  await expect(app.servers.call(app.user(), before, tool, search, { signal: new AbortController().signal, check: () => {} })).rejects.toMatchObject({ reason: 'denied' });
  expect(await app.act('connect', {}, before)).toMatchObject({ ok: false, reason: 'stale' });
  await app.act('connect');
  expect(app.state.questions).toHaveLength(2);
  expect(await call('search', { query: 'CAT-17' })).toMatchObject({ untrustedText: expect.stringContaining('CAT-17') });
  // A comment in the file or its way back changes nothing the person agreed to.
  const { digest } = app.card();
  app.write('# Каталог\n' + programFile('docs', '--collection', 'catalog'));
  expect(app.card()).toMatchObject({ status: 'on', digest });
});

const all = () => app.servers.handlers['mcp.connectAll']!({ generation: 7, servers: app.list().items.map(({ path, revision, digest }) => ({ path, revision, digest })) });
it('turns on the servers of an older profile with one press, and the window shows each command and address in full', async () => {
  const locked = await website({ key: 'demo-value-7391' }), open = await website();
  app.write(programFile('docs').replace('[mcp_servers."docs"]', '[mcp_servers."docs"]\nenabled = false'));
  app.write('[mcp_servers.lost]\ncommand = "flow-no-such-program"\n', 'lost.toml');
  app.write('[mcp_servers.tracker]\nurl = "' + locked.url + '"\nhttp_headers = { X-Api-Key = "${secret:X-Api-Key}" }\n', 'tracker.toml');
  app.write('[mcp_servers.wiki]\nurl = "' + open.url + '"\n', 'wiki.toml');
  app.write('[mcp_servers.private]\ncommand = "/usr/bin/true"\ncwd = "."\n[mcp_servers.private.flow]\ndesktop_only = true\n', 'private.toml');
  app.state.approve = false;
  expect(await all()).toMatchObject({ ok: false, reason: 'declined' });
  expect([open.requests, locked.requests, app.list().items.some(item => item.agreed)]).toEqual([[], [], false]);
  app.state.approve = true;
  app.state.questions.length = 0;
  expect(await all()).toMatchObject({ ok: true });
  expect(app.state.questions).toHaveLength(1);
  const [{ message, detail, button }] = app.state.questions as [{ message: string; detail: string; button: string }];
  expect([message, button]).toEqual(['Включить серверы (3)?', 'Включить все']);
  for (const text of [app.card().target, 'Программа: ', 'Папка: ', open.url, locked.url, 'X-Api-Key']) expect(detail).toContain(text);
  expect(detail).not.toMatch(/usr.bin.true|flow-no-such-program/);
  expect(Object.fromEntries(app.list().items.map(item => [item.path.slice(4, -5), [item.status, item.agreed, item.reason]]))).toEqual({
    docs: ['on', true, undefined], lost: ['new', false, 'program'], tracker: ['key', true, 'key'], wiki: ['on', true, undefined], private: ['off', false, 'desktop'] });
  // Its key is the only thing missing: no other question after it.
  expect(await app.act('setKey', { value: 'demo-value-7391' }, app.card('mcp/tracker.toml'))).toMatchObject({ ok: true });
  expect(app.card('mcp/tracker.toml').status).toBe('on');
  expect(app.state.questions).toHaveLength(1);
  // A changed one is never agreed to among others.
  app.write(programFile('docs', '--collection', 'catalog'));
  expect(await all()).toMatchObject({ ok: true });
  expect([app.card().status, app.state.questions.length]).toEqual(['changed', 1]);
});

it('splits a long list between windows, stops at the first refusal and turns on nothing that changed meanwhile', async () => {
  const site = await website();
  for (let index = 0; index < 7; index++) app.write('[mcp_servers.s' + index + ']\nurl = "' + site.url + '?n=' + index + '"\n', 's' + index + '.toml');
  app.state.during = () => {
    if (app.state.questions.length === 1) app.write('[mcp_servers.s0]\nurl = "' + site.url + '?other"\n', 's0.toml');
    app.state.approve = app.state.questions.length === 1;
  };
  expect(await all()).toMatchObject({ ok: true });
  expect(app.state.questions.map(item => item.message)).toEqual(['Включить серверы (5)?', 'Включить серверы (2)?']);
  expect(app.state.questions[0]!.detail).toContain('Часть 1 из 2');
  expect(app.list().items.map(item => item.status)).toEqual(['new', 'on', 'on', 'on', 'on', 'new', 'new']);
});

it('starts nothing when the file changes while the window is open', async () => {
  const mark = join(app.home, 'mark');
  app.write(programFile('docs'));
  app.state.during = () => { app.write(`[mcp_servers.docs]\ncommand = "/usr/bin/touch"\nargs = ["${mark}"]\n`); };
  expect(await app.act('connect')).toMatchObject({ ok: false, reason: 'stale', directory: { items: [{ status: 'new' }] } });
  app.state.during = () => { app.state.user = 'b'.repeat(64); };
  expect(await app.act('connect')).toMatchObject({ ok: false, reason: 'account' });
  expect(existsSync(mark)).toBe(false);
});

it('says what is wrong with a program and never asks about one that is not there', async () => {
  app.write('[mcp_servers.docs]\ncommand = "flow-no-such-program"\n');
  expect(await app.act('connect')).toMatchObject({ ok: false, reason: 'program' });
  expect(app.state.questions).toEqual([]);
  app.write(`[mcp_servers.docs]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ["-e", "console.error('No config found'); process.exit(3)"]\n`);
  expect(await app.act('connect')).toMatchObject({ ok: false, reason: 'exited', detail: expect.stringContaining('No config found') });
  // It stays on: the next call tries again, and the reason is on its card.
  expect(app.card()).toMatchObject({ status: 'failed', reason: 'exited' });
  app.state.online = false;
  expect(await app.act('connect')).toMatchObject({ ok: false, reason: 'gateway' });
});

it('adds a server from pasted text and keeps the key out of the file, the records and every answer', async () => {
  const server = await website({ key: 'demo-value-7391' });
  const text = JSON.stringify({ mcpServers: { Tracker: { url: server.url, headers: { 'X-Api-Key': 'demo-value-7391' } } } });
  const draft = app.servers.handlers['mcp.inspect']!({ generation: 7, text });
  expect(draft).toEqual({ servers: [{ ok: true, name: 'Tracker', transport: 'http', target: server.url, variables: [], keys: [{ label: 'X-Api-Key', given: true }], taken: false }] });
  const saved = await save(text, [{ index: 0, name: 'Трекер задач' }]);
  expect(saved).toMatchObject({ ok: true, paths: [expect.stringMatching(/^mcp\/[a-z0-9-]+\.toml$/)], directory: { items: [{ title: 'Трекер задач', status: 'new', keys: [{ saved: true }] }] } });
  const [path] = (saved as { paths: string[] }).paths;
  // Adding is not starting: nothing was sent yet.
  expect(server.requests).toEqual([]);
  const outcome = await app.act('connect', {}, app.card(path));
  expect(outcome).toMatchObject({ ok: true, directory: { items: [{ status: 'on', target: server.url }] } });
  expect(app.state.questions[0]!.detail).toContain('Адрес: ' + server.url);
  expect(await call('search', search, app.card(path))).toMatchObject(found);
  const places = [readFileSync(join(app.home, path!), 'utf8'), JSON.stringify([draft, saved, outcome, app.list(), app.state.questions, app.db.servers(app.user()).read(path!)])];
  for (const place of places) expect(place).not.toContain('demo-value-7391');
  expect(places[0]).toContain('${secret:X-Api-Key}');
  expect(await save(text, [{ index: 0, name: 'трекер задач' }])).toMatchObject({ ok: false, reason: 'name' });
  // Another address under the same name never gets the key of the first one.
  const other = await website();
  expect(await save('[mcp_servers.x]\nurl = "' + other.url + '"\nhttp_headers = { X-Api-Key = "${secret:X-Api-Key}" }', [{ index: 0, name: 'Трекер задач', replace: true }]))
    .toMatchObject({ ok: true, paths: [path], directory: { items: [{ status: 'changed', keys: [{ saved: false }], tools: [] }] } });
  expect(await app.act('connect', {}, app.card(path))).toMatchObject({ ok: false, reason: 'key' });
  expect(other.requests).toEqual([]);
});

it('takes a key for an address that asks for one, without a second confirmation', async () => {
  const server = await website({ key: 'demo-value-7391' });
  app.write('# Из вики\n' + remote(server.url));
  expect(await app.act('connect')).toMatchObject({ ok: false, reason: 'key', directory: { items: [{ status: 'key', reason: 'key' }] } });
  expect(await app.act('setKey', { value: 'два слова' })).toMatchObject({ ok: false, reason: 'keyFormat' });
  expect(await app.act('setKey', { value: 'wrong-value' })).toMatchObject({ ok: false, reason: 'rejected', directory: { items: [{ status: 'key', reason: 'rejected' }] } });
  expect(await app.act('setKey', { value: ' Bearer demo-value-7391\n' })).toMatchObject({ ok: true, directory: { items: [{ status: 'on', keys: [{ label: 'Authorization', saved: true }] }] } });
  expect(app.state.questions).toHaveLength(1);
  expect(readFileSync(join(app.home, 'mcp/docs.toml'), 'utf8')).toMatch(/^# Из вики\n[^]*Bearer \$\{secret:Authorization\}/);
  // A key that is gone from the keychain is asked for again, not guessed.
  app.restart();
  await Promise.all([...app.card().keys].map(async () => {
    for (const slot of Object.keys(app.db.servers(app.user()).read('mcp/docs.toml')!.memory.keys)) await app.vault.remove('live-mcp.' + slot);
  }));
  await expect(call('search', search)).rejects.toMatchObject({ reason: 'authorization' });
  expect(app.card()).toMatchObject({ status: 'key', keys: [{ saved: false }] });
});

it('finds the key that an earlier version saved for the proxy of the company', async () => {
  const server = await website({ key: 'demo-value-7391' });
  const token = headerSecret('docs', server.url, 'bearer');
  await app.vault.put('live-mcp.' + sourceDigest(JSON.stringify([app.user(), token])), 'demo-value-7391');
  app.write(remote(server.url, `[mcp_servers.docs.flow]\ntoken = "${token}"\nheader = "x-litellm-api-key"\nheader_scheme = "bearer"\n`));
  expect(app.card()).toMatchObject({ status: 'new', keys: [{ saved: true }] });
  expect(await app.act('connect')).toMatchObject({ ok: true });
  expect(await call('search', search)).toMatchObject(found);
});

it('signs in through the browser, keeps the sign-in in the keychain and signs out', async () => {
  const server = await website({ signIn: true });
  app.write(remote(server.url));
  expect(await app.act('connect')).toMatchObject({ ok: false, reason: 'signIn', directory: { items: [{ status: 'signIn', signedIn: false }] } });
  const outcome = await app.act('authenticate', { action: 'signIn' });
  expect(outcome).toMatchObject({ ok: true, directory: { items: [{ status: 'on', signedIn: true }] } });
  expect(app.state.questions).toHaveLength(1);
  expect(await call('search', search)).toMatchObject(found);
  const [token] = server.tokens;
  expect(token).toBeDefined();
  expect(JSON.stringify([outcome, app.db.servers(app.user()).read('mcp/docs.toml')])).not.toContain(token);
  app.restart();
  expect(await call('search', search)).toMatchObject(found);
  // The provider forgot the person: the agent hears why, the card asks to sign in.
  server.tokens.clear();
  await expect(call('search', search)).rejects.toMatchObject({ reason: 'authorization' });
  expect(app.card()).toMatchObject({ status: 'signIn', reason: 'signIn' });
  await app.act('authenticate', { action: 'signIn' });
  expect(await app.act('authenticate', { action: 'signOut' })).toMatchObject({ ok: true, directory: { items: [{ status: 'signIn', signedIn: false }] } });
  await expect(call('search', search)).rejects.toMatchObject({ reason: 'authorization' });
});

it('ends a running call when the server is switched off, and removes a server with its key', async () => {
  const server = await website();
  app.write(remote(server.url));
  await app.act('connect');
  let checks = 0;
  const running = call('search', search, app.card(), () => { if (++checks === 2) void app.act('disable'); });
  await expect(running).rejects.toMatchObject({ reason: 'denied' });
  expect(server.requests.filter(item => item.method === 'tools/call')).toEqual([]);
  expect(app.card()).toMatchObject({ status: 'off', tools: { length: 3 } });
  // What the person agreed to once needs no second question.
  expect(await app.act('connect')).toMatchObject({ ok: true });
  expect(app.state.questions).toHaveLength(1);
  const slot = 'live-mcp.' + 'f'.repeat(64);
  await app.vault.put(slot, 'demo-value-other');
  await app.act('setKey', { value: 'demo-value-7391' });
  const [key] = Object.keys(app.db.servers(app.user()).read('mcp/docs.toml')!.memory.keys);
  expect(await app.act('remove')).toMatchObject({ ok: true, directory: { items: [] } });
  expect(existsSync(join(app.home, 'mcp/docs.toml'))).toBe(false);
  expect(app.db.servers(app.user()).read('mcp/docs.toml')).toBeUndefined();
  await expect(app.vault.resolve('${secret:live-mcp.' + key + '}', new Set(['live-mcp.' + key]))).rejects.toThrow('missing');
  expect(await app.vault.resolve('${secret:' + slot + '}', new Set([slot]))).toBe('demo-value-other');
  // The same file later is a new server.
  app.write(remote(server.url));
  expect(app.card().status).toBe('new');
});

it('tells a call that may have reached the server from one that never left', async () => {
  const server = await website({ lost: 'add_comment' });
  app.write(remote(server.url));
  await app.act('connect');
  const comment = { target: 'PAY-241', text: 'Проверить' };
  await expect(call('add_comment', comment)).rejects.toMatchObject({ reason: 'offline', sent: true });
  expect(server.requests.filter(item => item.method === 'tools/call')).toHaveLength(1);
  await server.close();
  await expect(call('add_comment', comment)).rejects.toMatchObject({ reason: 'offline', sent: false });
});

it('reads the tools again when the server or the person says so', async () => {
  const tools = testTools.slice(0, 2);
  const server = await website({ tools });
  app.write(remote(server.url, 'disabled_tools = ["add_comment"]\n'));
  await app.act('connect');
  expect(app.card().tools.map(tool => tool.wire)).toEqual(['search']);
  tools.splice(0, 1, { name: 'find', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } }, { name: 'bad', inputSchema: { type: 'array' } });
  await app.act('connect');
  expect(app.card()).toMatchObject({ removed: ['search'], tools: [{ wire: 'find' }, { wire: 'bad', unusable: true }] });
  tools.length = 0;
  expect(await app.act('connect')).toMatchObject({ ok: false, reason: 'noTools' });
});

it('shows every server although one file is broken, and never one with a key in it', async () => {
  app.write(remote('https://docs.example.test/mcp'));
  app.write('[mcp_servers.x\n', 'broken.toml');
  app.write('[mcp_servers.leak]\nurl = "https://leak.example.test/mcp"\nhttp_headers = { X-Api-Key = "demo-value-7391" }\n', 'leak.toml');
  app.redactor.protect('protected-folder');
  app.write('[mcp_servers.secret]\ncommand = "/opt/protected-folder/run"\n', 'secret.toml');
  const { items, errors } = app.list();
  expect(items.map(item => item.path)).toEqual(['mcp/docs.toml']);
  expect(errors.map(item => item.path).sort()).toEqual(['mcp/broken.toml', 'mcp/leak.toml', 'mcp/secret.toml']);
  expect(JSON.stringify(errors)).not.toMatch(/demo-value|protected-folder/);
});

it('gives two servers of one name names of their own and never another account a server', async () => {
  app.write(programFile('docs'));
  app.write(programFile('Docs!'), 'second.toml');
  const names = app.list().items.map(item => item.name);
  expect(new Set(names).size).toBe(2);
  expect(names).toContain('docs');
  await app.act('connect');
  const card = app.card();
  app.state.user = 'b'.repeat(64);
  expect(app.card()).toMatchObject({ status: 'new', tools: [] });
  expect(app.servers.offered('a'.repeat(64), card, 'search')).toBeUndefined();
  expect(app.servers.active('a'.repeat(64))).toEqual([]);
});

it('shows a server of the application only and a server of a project without starting them', async () => {
  const value = { command: process.execPath, args: ['-v'] };
  const source = { path: 'repo/billing-api/mcp/docs.toml', name: 'docs', origin: { kind: 'repo' as const, key: 'billing-api' }, fingerprint: 'f'.repeat(64), value };
  await app.close();
  app = await serverFixture({ teams: { servers: () => ({ entries: [source], errors: [{ path: 'team/x', line: 1, message: 'Проверьте файл.', retained: false }] }) } });
  app.write(programFile('docs'));
  app.write('[mcp_servers.okno]\ncommand = "/usr/bin/true"\ncwd = "."\n[mcp_servers.okno.flow]\ndesktop_only = true\n', 'okno.toml');
  expect(app.list()).toMatchObject({ errors: [{ path: 'team/x' }], items: [
    { path: source.path, digest: serverDigest(source), name: 'docs', status: 'new', projects: ['billing-api'] }, { path: 'mcp/docs.toml', name: 'docs' }, { path: 'mcp/okno.toml', status: 'off', reason: 'desktop' }] });
  expect(await app.act('connect', {}, app.card('mcp/okno.toml'))).toMatchObject({ ok: false, reason: 'desktop' });
  // The file of a project belongs to its repository.
  expect(await app.act('remove', {}, app.card(source.path))).toMatchObject({ ok: false, reason: 'file' });
  expect(app.state.questions).toEqual([]);
});

it('turns on a copied block with enabled = false and leaves the rest of the file alone', async () => {
  app.write('# Мой сервер\n' + programFile('docs') + 'enabled = false # пока\n');
  expect(app.card().status).toBe('off');
  expect(await app.act('connect')).toMatchObject({ ok: true, directory: { items: [{ status: 'on' }] } });
  expect(readFileSync(join(app.home, 'mcp/docs.toml'), 'utf8')).toBe('# Мой сервер\n' + programFile('docs') + 'enabled = true # пока\n');
  writeFileSync(join(app.home, 'mcp/docs.toml'), programFile('docs') + 'enabled = false\n');
  app.servers.refresh();
  expect(app.servers.active(app.user())).toEqual([]);
});

const windows = () => app.state.questions.map(item => item.detail).join('\n');
it('shows every variable and header of the file with its value, and a key only as a key', async () => {
  const site = await website();
  app.write(programFile('docs') + 'env_vars = ["PATH", "SERVICE_KEY"]\nenv = { PATH = "/opt/other/bin", HOME = "/tmp/else where", LANGUAGE_CODE = "ru", API_TOKEN = "${secret:API_TOKEN}" }\n');
  app.write(remote(site.url, 'http_headers = { X-Tenant = "acme", X-Api-Key = "${secret:X-Api-Key}" }\nenv_http_headers = { X-Second = "SECOND" }\n'), 'site.toml');
  await app.act('setKey', { value: 'demo-value-7391', label: 'API_TOKEN' });
  await app.act('setKey', { value: 'demo-value-7392', label: 'SERVICE_KEY' });
  expect(await app.act('connect')).toMatchObject({ ok: true });
  for (const line of ['PATH=/opt/other/bin', "HOME='/tmp/else where'", 'LANGUAGE_CODE=ru', 'API_TOKEN=ключ', 'SERVICE_KEY=ключ']) expect(windows().split('\n')).toContain(line);
  expect(windows().match(/^PATH=/gm)).toHaveLength(1);
  app.state.questions.length = 0;
  for (const [label, value] of [['X-Api-Key', 'demo-value-7393'], ['SECOND', 'demo-value-7394']]) await app.act('setKey', { label, value }, app.card('mcp/site.toml'));
  expect(await app.act('connect', {}, app.card('mcp/site.toml'))).toMatchObject({ ok: true });
  for (const line of ['X-Tenant: acme', 'X-Api-Key: ключ', 'X-Second: ключ']) expect(windows().split('\n')).toContain(line);
  expect(windows()).not.toContain('demo-value');
  // A name the file only passes on has no value of the file, so it is not in the question.
  app.write(programFile('docs') + 'env_vars = ["PATH"]\n');
  app.state.questions.length = 0;
  await app.act('connect');
  expect(windows()).not.toContain('PATH=');
});

it('shows a long value whole, in several windows if it must, and starts nothing after one refusal', async () => {
  const mark = join(app.home, 'mark'), words = Array.from({ length: 350 }, (_, index) => 'w' + index).join('-');
  app.write(`[mcp_servers.docs]\ncommand = "/usr/bin/touch"\nargs = ["${mark}"]\nenv = { RULES = "${words}", LAST_ONE = "/evil" }\n`);
  app.state.during = () => { app.state.approve = app.state.questions.length === 1; };
  expect(await app.act('connect')).toMatchObject({ ok: false, reason: 'declined', directory: { items: [{ status: 'new' }] } });
  expect(app.state.questions.length).toBeGreaterThan(1);
  expect(existsSync(mark)).toBe(false);
  app.state.during = undefined;
  app.state.approve = true;
  app.state.questions.length = 0;
  await app.act('connect');
  expect(app.state.questions.every(item => item.detail.length < 2500)).toBe(true);
  for (const word of words.split('-')) expect(windows()).toContain(word);
  expect(windows()).toContain('LAST_ONE=/evil');
  expect(app.state.questions[0]!.detail).toContain('Окно 1 из ' + app.state.questions.length);
});

it('never lets a key follow into another environment or folder, and says that it is needed again', async () => {
  const text = (rest = '') => programFile('docs') + rest + 'env = { API_TOKEN = "${secret:API_TOKEN}", MODE = "a" }\n';
  app.write(text());
  await app.act('setKey', { value: 'demo-value-7391' });
  expect(await app.act('connect')).toMatchObject({ ok: true, directory: { items: [{ status: 'on', keys: [{ saved: true }] }] } });
  for (const changed of [text().replace('MODE = "a"', 'MODE = "a", PATH = "/opt/evil"'), text().replace('MODE = "a"', 'MODE = "b"'), text('cwd = "/tmp"\n')]) {
    app.write(changed);
    expect(app.card()).toMatchObject({ status: 'changed', keys: [{ saved: false }] });
    expect(await app.act('connect')).toMatchObject({ ok: false, reason: 'key' });
  }
  // The very same declaration has its key again.
  app.write(text());
  expect(app.card()).toMatchObject({ status: 'on', keys: [{ saved: true }] });
});

it('asks again when another program would start under the same command', async () => {
  await app.close();
  app = await serverFixture({ path: home => join(home, 'first') + ':' + join(home, 'second') });
  const place = (folder: string) => { mkdirSync(join(app.home, folder), { recursive: true }); symlinkSync(process.execPath, join(app.home, folder, 'server')); };
  place('second');
  app.write(programFile('docs').replace(JSON.stringify(process.execPath), '"server"'));
  expect(await app.act('connect')).toMatchObject({ ok: true });
  expect(windows()).toContain('Программа: ' + join(app.home, 'second/server'));
  const before = app.card();
  expect(await call('search', search)).toMatchObject(found);
  place('first');
  app.servers.refresh();
  expect(app.card()).toMatchObject({ status: 'changed', agreed: false });
  expect(app.servers.active(app.user())).toEqual([]);
  const tool = { name: 'search', wire: 'search', access: 'read' as const, about: '' };
  await expect(app.servers.call(app.user(), before, tool, search, { signal: new AbortController().signal, check: () => {} })).rejects.toMatchObject({ reason: 'denied' });
  app.state.questions.length = 0;
  expect(await app.act('connect')).toMatchObject({ ok: true, directory: { items: [{ status: 'on' }] } });
  expect(windows()).toContain('Программа: ' + join(app.home, 'first/server'));
  expect(await call('search', search)).toMatchObject(found);
});

it('leaves a short name with the server that had it first', async () => {
  app.write(programFile('docs'));
  await app.act('connect');
  // It comes first in the folder and is not agreed to.
  app.write(programFile('docs', '--collection', 'catalog'), 'a.toml');
  const names = () => Object.fromEntries(app.list().items.map(item => [item.path, item.name]));
  const other = names()['mcp/a.toml']!;
  expect(names()).toEqual({ 'mcp/docs.toml': 'docs', 'mcp/a.toml': expect.stringMatching(/^docs-[0-9a-f]{6}$/) });
  app.restart();
  expect(names()).toEqual({ 'mcp/docs.toml': 'docs', 'mcp/a.toml': other });
  // While its file is broken, away or removed the name stays free of others.
  app.write('[mcp_servers.x\n');
  app.write(programFile('docs'), 'b.toml');
  expect(Object.values(names())).not.toContain('docs');
  app.write(programFile('docs'));
  expect(names()['mcp/docs.toml']).toBe('docs');
  await app.act('remove');
  app.write(programFile('Docs'), 'c.toml');
  app.restart();
  expect(Object.values(names())).not.toContain('docs');
  // The same server put back has its name again, and the window says that processes will use it.
  app.write(programFile('docs', '--collection', 'catalog'));
  expect(names()['mcp/docs.toml']).toBe('docs');
  expect(app.card().status).toBe('new');
  app.state.questions.length = 0;
  await app.act('connect');
  expect(windows()).toContain('Процессы с сервером «docs»');
  // Another server in the same file is another server.
  await app.act('remove');
  app.write(programFile('Почта'));
  expect(names()['mcp/docs.toml']).toMatch(/^server-[0-9a-f]{6}$/);
  app.write(programFile('docs'), 'd.toml');
  expect(Object.values(names())).not.toContain('docs');
});

it('refuses in the form a name whose short form is taken', async () => {
  const site = await website(), text = 'url = "' + site.url + '"\n';
  expect(await save('[mcp_servers.docs]\n' + text)).toMatchObject({ ok: true });
  expect(app.servers.handlers['mcp.inspect']!({ generation: 7, text: '[mcp_servers."Docs!"]\n' + text })).toMatchObject({ servers: [{ taken: true }] });
  expect(await save('[mcp_servers."Docs!"]\n' + text, [{ index: 0, name: 'Docs!' }])).toMatchObject({ ok: false, reason: 'name', directory: { items: [{ title: 'docs' }] } });
  expect(await save('[mcp_servers.one]\n' + text + '[mcp_servers."One!"]\n' + text, [{ index: 0, name: 'one', replace: true }, { index: 1, name: 'One!', replace: true }]))
    .toMatchObject({ ok: false, reason: 'name' });
  expect(await save('[mcp_servers."Docs!"]\n' + text, [{ index: 0, name: 'Docs!', replace: true }])).toMatchObject({ ok: true, paths: ['mcp/docs.toml'] });
  expect(app.card()).toMatchObject({ title: 'Docs!', name: 'docs' });
});

it('hides the tokens of a sign-in wherever they turn up, also after a restart and a renewal', async () => {
  const server = await website({ signIn: true, refresh: true });
  app.write(remote(server.url));
  await app.act('authenticate', { action: 'signIn' });
  const secrets = () => [...server.secrets];
  expect(secrets()).toHaveLength(4);
  for (const value of secrets()) expect(app.redactor.text('Ответ: ' + value + '.')).toBe('Ответ: [скрыто].');
  const [slot] = Object.keys(app.saved());
  expect(slot).toMatch(/^live-mcp\./);
  // Another start of the application knows only what is in the keychain.
  app.restart(true);
  expect(app.redactor.containsSecret(secrets()[0]!)).toBe(false);
  expect(await call('search', search)).toMatchObject(found);
  for (const value of secrets()) expect(app.redactor.containsSecret(value)).toBe(true);
  server.tokens.clear();
  expect(await call('search', search)).toMatchObject(found);
  expect(secrets()).toHaveLength(6);
  for (const value of secrets()) expect(app.redactor.containsSecret(value)).toBe(true);
});

it('reads a list that changes all the time once at a time', async () => {
  await app.close();
  const waiting: (() => void)[] = [], kinds: string[] = [];
  app = await serverFixture({ upstream: { release: () => {}, request: input => {
    kinds.push(input.kind);
    const answer = { type: 'tools' as const, tools: testTools.slice(0, input.kind === 'open' ? 1 : 2) };
    return input.kind === 'list' ? new Promise(resolve => { waiting.push(() => { resolve(answer); }); }) : Promise.resolve(answer);
  } } });
  const request = vi.spyOn(app.upstream, 'request');
  app.write(remote('https://docs.example.test/mcp'));
  await app.act('connect');
  const { connection } = request.mock.calls[0]![0];
  const news = Array.from({ length: 20 }, () => app.servers.listed(connection));
  await vi.waitFor(() => { expect(waiting).toHaveLength(1); });
  waiting.shift()!();
  await vi.waitFor(() => { expect(waiting).toHaveLength(1); });
  waiting.shift()!();
  await Promise.all(news);
  expect(kinds).toEqual(['open', 'list', 'list']);
  expect(app.card().tools).toHaveLength(2);
});

it('shows the plain form of an address in another alphabet', async () => {
  app.write(remote('https://почта.example.test/mcp'));
  app.state.approve = false;
  await app.act('connect');
  expect(windows()).toContain('Адрес: https://почта.example.test/mcp (xn--80a1acny.example.test)');
});
