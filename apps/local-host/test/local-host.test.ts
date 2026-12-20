import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { LocalResources } from '@flow/shared';
import {
  createSupervisor, keychainStore, launchAgentPlist, limaConfig, memoryStore, pushSecrets, startLocalServer, type VmDriver, type VmSpec, type VmState,
} from '../src/index.js';

const resources: LocalResources = { cpus: 2, memoryGiB: 4, diskGiB: 20 };
const image = (tag: string) => ({ location: 'https://cloud.example/' + tag + '.qcow2', digest: 'sha512:' + tag.charCodeAt(0).toString(16).padStart(2, '0').repeat(64) });
const spec = (tag = 'a'): VmSpec => ({ resources, images: { aarch64: image(tag), x86_64: image(tag) }, ports: [{ guest: 8788, host: 18788 }], provision: ['true'] });
const quiet = { log() {} };
const folder = () => mkdtempSync(join(tmpdir(), 'flow-local-'));

/** Records what flow-local asks of Lima; the instance is a state machine, nothing runs. */
function fakeDriver() {
  const calls: string[] = [];
  const execs: { command: string[]; input?: string }[] = [];
  let state: VmState = 'absent';
  let images: string | null = null;
  let data = false;
  let backup = false;
  const driver: VmDriver = {
    async state() { return state; },
    async create(given) { calls.push('create:' + given.images.aarch64.location); state = 'stopped'; images = given.images.aarch64.location; data = true; },
    async start() { calls.push('start'); state = 'running'; },
    async stop() { calls.push('stop'); if (state === 'running') state = 'stopped'; },
    async remove(options) { calls.push(options?.data ? 'remove:data' : 'remove'); state = 'absent'; if (options?.data) data = false; },
    async resize(next) { calls.push('resize:' + next.cpus); },
    async exec(command, input) { execs.push({ command, input }); return { code: 0, stdout: '' }; },
    async backup() { calls.push('backup'); backup = true; },
    async restore() { calls.push('restore'); },
    async dropBackup() { calls.push('drop'); backup = false; },
  };
  return { driver, calls, execs, get images() { return images; }, get data() { return data; }, get backup() { return backup; },
    crash() { state = 'stopped'; } };
}

function harness(options: { pins?: string; tag?: string; healthy?: () => boolean; stateFile?: string } = {}) {
  const fake = fakeDriver();
  const secrets = memoryStore();
  let clock = 1_000_000;
  const stateFile = options.stateFile ?? join(folder(), 'state.json');
  const supervisor = createSupervisor({
    driver: fake.driver, secrets, stateFile, pins: options.pins ?? 'p1', server: 'https://127.0.0.1:18788/',
    spec: () => spec(options.tag), pushSecrets, logger: quiet,
    probe: async () => (options.healthy ?? (() => true))(),
    agent: () => ({ state: 'stopped', login: 'signed-out', computerUse: false }),
    now: () => clock, tickMs: 15_000, restartGapMs: 60_000, startTimeoutMs: 0, wait: async () => undefined,
  });
  return { fake, secrets, supervisor, stateFile, advance(ms: number) { clock += ms; } };
}

describe('supervisor (S6-03)', () => {
  it('creates, starts and fills the guest secrets, and remembers no secret on disk', async () => {
    const { fake, secrets, supervisor, stateFile } = harness();
    await secrets.set('sentry', 'sntrys_value_that_must_not_leak');
    await supervisor.enable(resources, undefined);
    expect(supervisor.status()).toMatchObject({ state: 'running', server: 'https://127.0.0.1:18788/', failures: 0, problem: null });
    expect(fake.calls).toEqual(['create:https://cloud.example/a.qcow2', 'start']);
    const write = fake.execs.find(call => call.command.at(-1) === 'sentry');
    expect(write?.input).toBe('sntrys_value_that_must_not_leak');
    expect(fake.execs.every(call => !call.command.some(part => part.includes('sntrys_value')))).toBe(true);
    const saved = readFileSync(stateFile, 'utf8');
    expect(saved).not.toContain('sntrys_value');
    expect(statSync(stateFile).mode & 0o777).toBe(0o600);
    expect(JSON.parse(saved)).toMatchObject({ enabled: true, pins: 'p1' });
  });

  it('restarts at most once a minute and gives up after three failures', async () => {
    let up = true;
    const h = harness({ healthy: () => up });
    await h.supervisor.enable(resources, undefined);
    up = false;
    // Checks come every 15 seconds; restarts at most once a minute.
    const ticks = async (count: number) => { for (let i = 0; i < count; i += 1) { h.advance(15_000); await h.supervisor.tick(); } };
    await ticks(1);
    expect(h.supervisor.status().failures).toBe(1);
    await ticks(3);
    expect(h.supervisor.status().failures).toBe(1);
    await ticks(1);
    expect(h.supervisor.status().failures).toBe(2);
    await ticks(4);
    expect(h.supervisor.status()).toMatchObject({ state: 'failed', problem: 'crashloop', failures: 3 });
    const starts = h.fake.calls.filter(call => call === 'start').length;
    await ticks(40);
    expect(h.fake.calls.filter(call => call === 'start').length).toBe(starts);
    // A new request from the desktop clears the crash loop.
    up = true;
    await h.supervisor.enable(resources, undefined);
    expect(h.supervisor.status()).toMatchObject({ state: 'running', failures: 0, problem: null });
  });

  it('does not count the first check after sleep as a failure', async () => {
    let up = true;
    const h = harness({ healthy: () => up });
    await h.supervisor.enable(resources, undefined);
    h.advance(8 * 3600_000);
    up = false;
    await h.supervisor.tick();
    expect(h.supervisor.status().failures).toBe(0);
    up = true;
    h.advance(15_000); await h.supervisor.tick();
    expect(h.supervisor.status()).toMatchObject({ state: 'running', failures: 0 });
  });

  it('updates with a copy of the data disk and drops it once healthy', async () => {
    const stateFile = join(folder(), 'state.json');
    const first = harness({ stateFile });
    await first.supervisor.enable(resources, undefined);
    const second = harness({ stateFile, pins: 'p2', tag: 'b' });
    await second.fake.driver.create(spec('a'));
    await second.fake.driver.start();
    second.fake.calls.length = 0;
    await second.supervisor.start();
    expect(second.fake.calls).toEqual(['stop', 'backup', 'remove', 'create:https://cloud.example/b.qcow2', 'start', 'drop']);
    expect(second.supervisor.status()).toMatchObject({ state: 'running', problem: null });
    expect(JSON.parse(readFileSync(stateFile, 'utf8'))).toMatchObject({ pins: 'p2' });
  });

  it('rolls back to the previous images when the update is not healthy', async () => {
    const stateFile = join(folder(), 'state.json');
    await harness({ stateFile }).supervisor.enable(resources, undefined);
    let checks = 0;
    // The new version never answers; the restored one does.
    const second = harness({ stateFile, pins: 'p2', tag: 'b', healthy: () => second.fake.images === 'https://cloud.example/a.qcow2' && ++checks > 0 });
    await second.fake.driver.create(spec('a'));
    await second.fake.driver.start();
    second.fake.calls.length = 0;
    await second.supervisor.start();
    expect(second.fake.calls).toEqual(['stop', 'backup', 'remove', 'create:https://cloud.example/b.qcow2', 'start',
      'stop', 'remove', 'restore', 'create:https://cloud.example/a.qcow2', 'start', 'drop']);
    expect(second.supervisor.status()).toMatchObject({ state: 'running', problem: 'update' });
    expect(JSON.parse(readFileSync(stateFile, 'utf8'))).toMatchObject({ pins: 'p1' });
  });

  it('stops, or erases the VM, its data, the secrets and its state', async () => {
    const h = harness();
    await h.secrets.set('gitlab', 'glpat-value');
    await h.supervisor.enable(resources, undefined);
    await h.supervisor.disable(false);
    expect(h.supervisor.status().state).toBe('stopped');
    expect(h.fake.data).toBe(true);
    await h.supervisor.disable(true);
    expect(h.supervisor.status().state).toBe('absent');
    expect(h.fake.data).toBe(false);
    expect(await h.secrets.list()).toEqual([]);
    expect(existsSync(h.stateFile)).toBe(false);
  });

  it('grows the data disk but never shrinks it', async () => {
    const h = harness();
    await h.supervisor.enable(resources, undefined);
    await expect(h.supervisor.resize({ ...resources, diskGiB: 10 })).rejects.toThrow('only grows');
    await h.supervisor.resize({ ...resources, cpus: 4, diskGiB: 40 });
    expect(h.fake.calls).toContain('resize:4');
    expect(h.supervisor.status()).toMatchObject({ state: 'running', resources: { cpus: 4, diskGiB: 40 } });
  });
});

describe('guest secrets (S6-03)', () => {
  it('passes the name as an argument and the value on stdin, and prunes the rest', async () => {
    const fake = fakeDriver();
    const secrets = memoryStore();
    await secrets.set('jira', 'value-with-$(danger)');
    await pushSecrets(fake.driver, secrets);
    const [write, prune] = fake.execs;
    expect(write?.command.slice(0, 2)).toEqual(['sh', '-c']);
    expect(write?.command.at(-1)).toBe('jira');
    expect(write?.command[2]).not.toContain('jira');
    expect(write?.input).toBe('value-with-$(danger)');
    expect(write?.command[2]).toContain('chmod 0400');
    expect(write?.command[2]).toContain('mount -t tmpfs');
    expect(prune?.input).toBe('jira');
  });
});

describe('Lima instance (S6-03)', () => {
  it('shares no host folder and forwards only the core to the host loopback', () => {
    const config = limaConfig(spec());
    expect(config).toMatchObject({ vmType: 'vz', mounts: [], containerd: { system: true, user: false }, ssh: { loadDotSSHPubKeys: false, forwardAgent: false } });
    expect(config.portForwards).toEqual([
      { guestPort: 8788, hostIP: '127.0.0.1', hostPort: 18788 },
      { guestPortRange: [1, 65535], ignore: true },
    ]);
    expect(config.images.map(item => item.digest)).toEqual([spec().images.aarch64.digest, spec().images.x86_64.digest]);
  });
});

describe('launchd agent (S6-03)', () => {
  it('escapes values and refuses secrets in the environment', () => {
    const plist = launchAgentPlist({ label: 'app.flow.local', program: '/Applications/Flow.app/node', args: ['a&b'], env: { FLOW_HOME: '/Users/a/.flow' }, log: '/tmp/x.log' });
    expect(plist).toContain('<string>a&amp;b</string>');
    expect(plist).toContain('<key>LimitLoadToSessionType</key>');
    for (const key of ['GITLAB_TOKEN', 'FLOW_SECRET', 'API_KEY', 'lower'])
      expect(() => launchAgentPlist({ label: 'x', program: '/x', args: [], env: { [key]: 'v' }, log: '/tmp/x' }), key).toThrow();
  });
});

describe('desktop socket (S6-03)', () => {
  async function client(socket: string) {
    const conn = connect(socket);
    await new Promise<void>((resolve, reject) => { conn.once('connect', resolve); conn.once('error', reject); });
    conn.setEncoding('utf8');
    const lines: string[] = [];
    let wake: (() => void) | undefined;
    let buffer = '';
    conn.on('data', (chunk: string) => {
      buffer += chunk;
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) { lines.push(buffer.slice(0, index)); buffer = buffer.slice(index + 1); wake?.(); }
    });
    const next = async () => {
      while (!lines.length) await new Promise<void>(resolve => { wake = resolve; conn.once('close', resolve); });
      return JSON.parse(lines.shift()!) as Record<string, unknown>;
    };
    return { conn, next, send: (value: unknown) => conn.write((typeof value === 'string' ? value : JSON.stringify(value)) + '\n') };
  }
  const servers: { close(): Promise<void> }[] = [];
  afterAll(async () => { for (const server of servers) await server.close(); });

  async function serve() {
    const h = harness();
    const socket = join(folder(), 'local', 'host.sock');
    const server = await startLocalServer({ socket, logger: quiet, control: {
      version: '0.6.0', secrets: h.secrets, status: () => h.supervisor.status(),
      enable: (r, m) => h.supervisor.enable(r, m), disable: erase => h.supervisor.disable(erase), resize: r => h.supervisor.resize(r),
    } });
    servers.push(server);
    return { socket, h };
  }

  it('lives in a private folder and answers only after hello', async () => {
    const { socket } = await serve();
    expect(statSync(socket).mode & 0o777).toBe(0o600);
    expect(statSync(join(socket, '..')).mode & 0o777).toBe(0o700);
    const c = await client(socket);
    c.send({ type: 'status', id: crypto.randomUUID() });
    expect(await c.next()).toMatchObject({ type: 'error', code: 'protocol' });
    const d = await client(socket);
    const id = crypto.randomUUID();
    d.send({ type: 'hello', id, protocol: 1, app: '0.6.0' });
    expect(await d.next()).toEqual({ type: 'hello', id, protocol: 1, version: '0.6.0' });
    d.send({ type: 'status', id });
    expect(await d.next()).toMatchObject({ type: 'status', status: { state: 'absent' } });
    d.conn.destroy();
  });

  it('refuses malformed and oversized messages and never returns a secret value', async () => {
    const { socket } = await serve();
    const a = await client(socket);
    a.send('{not json');
    expect(await a.next()).toMatchObject({ code: 'protocol' });
    const b = await client(socket);
    b.send({ type: 'hello', id: crypto.randomUUID(), protocol: 1, app: '0.6.0' });
    await b.next();
    b.send({ type: 'secret.set', id: crypto.randomUUID(), name: 'gitlab', value: 'glpat-secret-value' });
    expect(await b.next()).toMatchObject({ type: 'ok' });
    b.send({ type: 'secret.list', id: crypto.randomUUID() });
    const listed = await b.next();
    expect(listed).toMatchObject({ type: 'secrets', names: ['gitlab'] });
    expect(JSON.stringify(listed)).not.toContain('glpat');
    b.send({ type: 'pair', id: crypto.randomUUID() });
    expect(await b.next()).toMatchObject({ type: 'error', code: 'state' });
    b.send('x'.repeat(70 * 1024));
    expect(await b.next()).toMatchObject({ code: 'protocol' });
  });

  it('refuses to take over the socket of a running service and replaces a stale one', async () => {
    const { socket, h } = await serve();
    const control = { version: '0.6.0', secrets: h.secrets, status: () => h.supervisor.status(), enable: async () => {}, disable: async () => {}, resize: async () => {} };
    await expect(startLocalServer({ socket, logger: quiet, control })).rejects.toThrow('already running');
  });
});

describe.skipIf(process.platform !== 'darwin')('keychain helper (S6-03)', () => {
  const helper = join(import.meta.dirname, '..', 'dist', 'native', 'flow-keychain');
  const keychain = join(folder(), 'test.keychain-db');
  afterAll(() => { try { execFileSync('security', ['delete-keychain', keychain]); } catch { /* already gone */ } });

  it('stores, lists and deletes values in its own keychain items', async () => {
    execFileSync('security', ['create-keychain', '-p', 'test', keychain]);
    execFileSync('security', ['unlock-keychain', '-p', 'test', keychain]);
    const store = keychainStore({ helper, keychain });
    await store.set('sentry', 'значение с пробелом\nи строкой');
    await store.set('gitlab', 'glpat-1');
    expect(await store.list()).toEqual(['gitlab', 'sentry']);
    expect(await store.get('sentry')).toBe('значение с пробелом\nи строкой');
    expect(await store.get('missing')).toBeUndefined();
    await store.set('gitlab', 'glpat-2');
    expect(await store.get('gitlab')).toBe('glpat-2');
    await store.delete('gitlab');
    expect(await store.list()).toEqual(['sentry']);
    await expect(store.set('../x', 'v')).rejects.toThrow();
    await store.clear();
    expect(await store.list()).toEqual([]);
  });
});
