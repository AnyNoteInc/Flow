import type * as ChildProcess from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sourceDigest, type ServerSource } from '@flow/config';
import { localMcp } from './mcp-stdio';

// Replace the process boundary, not the planner. Fake Mach-O fixtures are
// never run. The local responder has no network, real profile or mailbox.
const launch = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async original => {
  const child = await original<typeof ChildProcess>();
  return { ...child, spawn: (binary: string, args: string[], options: { cwd: string }) => {
    if (launch(binary, args, options) === 'test-permissions') return child.spawn(process.execPath, args, options);
    return child.spawn(process.execPath, [join(options.cwd, 'responder.cjs')], options);
  } };
});

describe.skipIf(process.platform === 'win32')('local MCP', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(realpathSync(tmpdir()), 'flow-stdio-'));
    vi.stubEnv('HOME', home);
    launch.mockClear();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    rmSync(home, { recursive: true, force: true });
  });

  function fixture(name: 'okno' | 'grafana' | 'obsidian', reply = "emit({tools:[{name:'read'}]});") {
    const binary = join(home, {
      okno: '.local/bin/perry', grafana: '.local/share/mcp-grafana/v2.0.2/mcp-grafana', obsidian: '.nvm/versions/node/v25.9.0/bin/node',
    }[name]);
    const entry = join(home, '.local/share/mcp-obsidian/node_modules/@bitbonsai/mcpvault/dist/server.js');
    const config = join(home, 'Library/Application Support/okno/config.toml');
    const vault = join(home, 'Library/Mobile Documents/iCloud~md~obsidian/Documents');
    const args = {
      okno: ['tools', 'okno', 'mcp', 'serve'],
      grafana: ['-t', 'stdio', '--disable-write', '--usage-stats=disabled',
        '--enabled-tools=search,datasource,dashboard,folder,prometheus,loki,elasticsearch,graphite,tempo,alerting,navigation,annotations'],
      obsidian: [entry, vault],
    }[name];
    for (const dir of [dirname(binary), dirname(config), dirname(entry), vault]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(binary, Buffer.from('cffaedfe' + '00'.repeat(32), 'hex'), { mode: 0o700 });
    writeFileSync(config, 'synthetic', { mode: 0o600 });
    writeFileSync(entry, '// synthetic', { mode: 0o700 });
    writeFileSync(join(home, 'responder.cjs'), `
const { writeFileSync, appendFileSync } = require('node:fs');
writeFileSync('pid', String(process.pid));
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  appendFileSync('requests', line + '\\n');
  const { id, params } = JSON.parse(line);
  const emit = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
  if (id === 1) return emit({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: '${name}' } });
  if (!id) return;
  ${reply}
});
`);
    const value = { command: binary, args, ...(name === 'grafana' && { env: { GRAFANA_URL: 'https://grafana.example.test' } }) };
    const source: ServerSource = { name, path: 'mcp/' + name + '.toml', origin: { kind: 'user' }, value,
      fingerprint: sourceDigest(JSON.stringify(value)) };
    const requests = () => readFileSync(join(home, 'requests'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const pid = () => Number(readFileSync(join(home, 'pid'), 'utf8'));
    const controller = new AbortController();
    return { binary, source, args, entry, config, vault, requests, pid, controller, signal: controller.signal };
  }

  it.each(['grafana', 'obsidian', 'okno'] as const)('pins %s and isolates its paged discovery', async name => {
    const { source, args, binary, signal, config, requests, pid } = fixture(name,
      "id === 2 ? emit({tools:[{name:'read'}],nextCursor:'opaque'}) : emit({tools:[{name:'search'}]});");
    const client = localMcp(source)!;
    expect(client.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(launch).not.toHaveBeenCalled();
    await expect(client.request(undefined, signal, () => {})).resolves.toEqual([{ name: 'read' }, { name: 'search' }]);
    const expected = name === 'obsidian'
      ? ['--permission', '--no-addons', '--allow-fs-read=' + join(home, '.local/share/mcp-obsidian/node_modules'), '--allow-fs-read=' + args[1], ...args]
      : name === 'okno' ? [...args, '--confirm', '--config', config] : args;
    expect(launch).toHaveBeenCalledWith(binary, expected, {
      cwd: home, detached: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
      env: { HOME: home, USER: expect.any(String), PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', TZ: 'Europe/Moscow',
        ...(name === 'grafana' && { GRAFANA_URL: 'https://grafana.example.test' }) },
    });
    expect(requests().map(q => q.method)).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/list']);
    expect(requests().at(-1).params).toEqual({ cursor: 'opaque' });
    expect(() => process.kill(pid(), 0)).toThrow();
  });

  it('discards disabled or arbitrary declarations without launching any program', () => {
    const { source, args } = fixture('grafana');
    const changes: Partial<ServerSource['value']>[] = [
      { enabled: false }, { command: 'npx' }, { args: args.filter(a => a !== '--disable-write') }, { args: [...args, '--extra'] },
      { env: { GRAFANA_URL: 'https://grafana.example.test', OTHER: 'env' } }, { env: { GRAFANA_URL: 'http://example.test' } },
      { env: { GRAFANA_URL: 'https://somebody@example.test' } }, { env: { GRAFANA_URL: 'https://example.test/path' } },
      { flow: { desktop_only: true as const } },
    ];
    for (const patch of changes) expect(localMcp({ ...source, value: { ...source.value, ...patch } })).toBeUndefined();
    expect(localMcp({ ...source, origin: { kind: 'team', key: 'other' } })).toBeUndefined();
    expect(launch).not.toHaveBeenCalled();
  });

  it('lets the Node server read a fixture note but not the private config or write to the vault', async () => {
    const { source, signal, entry, config, vault } = fixture('obsidian');
    const note = join(vault, 'Note.md');
    writeFileSync(note, 'Example');
    writeFileSync(entry, `
const fs = require('node:fs');
const canRead = fs.readFileSync(${JSON.stringify(note)}, 'utf8') === 'Example';
const blocked = fn => { try { fn(); } catch (e) { return e.code === 'ERR_ACCESS_DENIED'; } };
const privateFiles = blocked(() => fs.readFileSync(${JSON.stringify(config)}));
const readOnly = blocked(() => fs.writeFileSync(${JSON.stringify(note)}, 'modified'));
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id } = JSON.parse(line);
  if (!id) return;
  const result = id === 1 ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'obsidian' } }
    : { tools: [{ canRead, privateFiles, readOnly }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
});
`);
    launch.mockReturnValueOnce('test-permissions');
    await expect(localMcp(source)!.request(undefined, signal, () => {}))
      .resolves.toEqual([{ canRead: true, privateFiles: true, readOnly: true }]);
    expect(readFileSync(note, 'utf8')).toBe('Example');
  });

  it.each(['okno', 'obsidian'] as const)('rejects %s source or file replacement before launch', async name => {
    const { source, binary, entry, config, signal } = fixture(name);
    const client = localMcp(source)!;
    writeFileSync(name === 'okno' ? config : entry, 'replacement');
    expect(localMcp(source)?.digest).not.toBe(client.digest);
    await expect(client.request(undefined, signal, () => {})).rejects.toThrow('Local MCP unavailable');
    chmodSync(binary, 0o777);
    expect(localMcp(source)).toBeUndefined();
    unlinkSync(binary);
    symlinkSync(entry, binary);
    expect(localMcp(source)).toBeUndefined();
    expect(launch).not.toHaveBeenCalled();
  });

  it('sends one approved operation and no environment from its payload', async () => {
    const { source, signal, requests } = fixture('obsidian', "emit({content:[{type:'text',text:'found'}]});");
    const action = { name: 'read', arguments: { path: 'note.md' } };
    const client = localMcp(source)!;
    const pending = client.request(action, signal, () => {});
    action.arguments.path = 'changed';
    await expect(pending).resolves.toEqual({ content: [{ type: 'text', text: 'found' }] });
    expect(requests().at(-1)).toEqual({ id: 2, method: 'tools/call', jsonrpc: '2.0',
      params: { name: 'read', arguments: { path: 'note.md' } } });
    source.value.disabled_tools = ['read'];
    await expect(client.request(action, signal, () => {})).rejects.toThrow();
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('checks access before launch and before the operation', async () => {
    const { source, signal, requests } = fixture('okno');
    const client = localMcp(source)!;
    const revoked = () => { throw new Error('confidential'); };
    await expect(client.request(undefined, signal, revoked)).rejects.toThrow(/^Local MCP unavailable$/);
    expect(launch).not.toHaveBeenCalled();
    await expect(client.request({ name: 'read', arguments: {} }, signal,
      () => { if (existsSync(join(home, 'requests'))) revoked(); })).rejects.toThrow(/^Local MCP unavailable$/);
    expect(requests()).toHaveLength(1);
  });

  it('interrupts a stalled process, closes its pipes and reaps it', async () => {
    const { source, controller, signal, pid, requests } = fixture('okno', '');
    const pending = expect(localMcp(source)!.request(undefined, signal, () => {})).rejects.toThrow(/^Local MCP unavailable$/);
    await vi.waitFor(() => expect(requests()).toHaveLength(3), 3000);
    controller.abort(new Error('private reason'));
    await pending;
    expect(() => process.kill(pid(), 0)).toThrow();
  });

  it.each([
    "emit({tools:[],nextCursor:'repeat'});", "emit({isError:true,content:[{type:'text',text:'private'}]});",
    "process.stdout.write('private\\n');", "process.stdout.write('x'.repeat(2*1024*1024+1));",
    "process.stderr.write('private'); process.exit(1);",
  ])('does not pass through invalid frames or diagnostics (%#)', async reply => {
    const { source, signal } = fixture('okno', reply);
    await expect(localMcp(source)!.request(undefined, signal, () => {})).rejects.toThrow(/^Local MCP unavailable$/);
  });
});
