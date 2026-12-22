import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { sourceDigest, type ServerSource } from '@flow/config';

type Action = { name: string; arguments: Record<string, unknown> };
type Plan = { home: string; binary: string; args: string[]; env: Record<string, string>; digest: string };
const unavailable = () => new Error('Local MCP unavailable');
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const grafana = ['-t', 'stdio', '--disable-write', '--usage-stats=disabled',
  '--enabled-tools=search,datasource,dashboard,folder,prometheus,loki,elasticsearch,graphite,tempo,alerting,navigation,annotations'];
const signatures = new Map<string, { stamp: string; hash: string }>();

function directory(path: string) {
  const d = lstatSync(path, { bigint: true });
  if (!d.isDirectory() || d.uid !== BigInt(process.getuid!()) || (d.mode & 0o022n) || realpathSync(path) !== path)
    throw unavailable();
  return [d.dev, d.ino, d.birthtimeNs].join('.');
}

// The private okno config is identified by file metadata only. The key must
// never enter Flow. Executables and the Node entry point are hashed once per
// inode/change stamp, not on every check of the conversation's permissions.
function identify(path: string, kind: 'config' | 'binary' | 'script') {
  const parent = directory(dirname(path));
  function stamp(fd?: number) {
    const s = fd === undefined ? lstatSync(path, { bigint: true }) : fstatSync(fd, { bigint: true });
    if (!s.isFile() || s.nlink !== 1n || s.uid !== BigInt(process.getuid!()) || realpathSync(path) !== path ||
        (s.mode & (kind === 'config' ? 0o077n : 0o022n)) || s.size < 1n || s.size > 256n * 1024n * 1024n ||
        (kind === 'binary' && (!(s.mode & 0o100n) || s.size < 32n))) throw unavailable();
    return [parent, s.dev, s.ino, s.birthtimeNs, s.ctimeNs, s.mtimeNs, s.size].join('.');
  }
  const before = stamp();
  if (kind === 'config') return before;
  const cached = signatures.get(path);
  if (cached?.stamp === before) return cached;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (stamp(fd) !== before) throw unavailable();
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(256 * 1024);
    let bytes = 0;
    for (let n; (n = readSync(fd, buffer, 0, buffer.length, null)) > 0;) {
      if (!bytes && kind === 'binary' && (n < 4 || ![0xcffaedfe, 0xcafebabe, 0xcafebabf].includes(buffer.readUInt32BE())))
        throw unavailable();
      bytes += n;
      if (bytes > 256 * 1024 * 1024) throw unavailable();
      hash.update(buffer.subarray(0, n));
    }
    if (stamp(fd) !== before || stamp() !== before || BigInt(bytes) !== fstatSync(fd, { bigint: true }).size)
      throw unavailable();
    const result = { stamp: before, hash: hash.digest('hex') };
    signatures.set(path, result);
    return result;
  } finally { closeSync(fd); }
}

// Reconstruct the complete launch plan from known programs. Never run a
// command, shell, package installer or environment supplied by an agent.
function plan({ name, path, value, origin, fingerprint }: ServerSource): Plan {
  if (!('command' in value) || origin.kind !== 'user' || path !== 'mcp/' + name + '.toml' ||
      value.enabled === false || value.cwd || value.flow?.desktop_only || value.flow?.token) throw unavailable();
  const home = homedir();
  const env: Record<string, string> = { HOME: home, USER: userInfo().username,
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', TZ: 'Europe/Moscow' };
  const expected = (binary: string, args: string[]) => {
    if (value.command !== binary || JSON.stringify(value.args) !== JSON.stringify(args)) throw unavailable();
  };
  let binary: string, args: string[], binding: unknown;
  if (name === 'okno' && !value.env) {
    binary = join(home, '.local/bin/perry');
    const config = join(home, 'Library/Application Support/okno/config.toml');
    args = ['tools', 'okno', 'mcp', 'serve'];
    expected(binary, args);
    args.push('--confirm', '--config', config);
    binding = identify(config, 'config');
  } else if (name === 'grafana') {
    binary = join(home, '.local/share/mcp-grafana/v2.0.2/mcp-grafana');
    args = [...grafana];
    expected(binary, args);
    const url = value.env?.GRAFANA_URL;
    if (!url || Object.keys(value.env!).length !== 1 || !url.startsWith('https://') ||
        ![url, url.replace(/\/$/, '')].includes(new URL(url).origin)) throw unavailable();
    env.GRAFANA_URL = url;
  } else if (name === 'obsidian' && !value.env) {
    binary = join(home, '.nvm/versions/node/v25.9.0/bin/node');
    const modules = join(home, '.local/share/mcp-obsidian/node_modules');
    const entry = join(modules, '@bitbonsai/mcpvault/dist/server.js');
    const vault = join(home, 'Library/Mobile Documents/iCloud~md~obsidian/Documents');
    expected(binary, [entry, vault]);
    args = ['--permission', '--no-addons', '--allow-fs-read=' + modules, '--allow-fs-read=' + vault, entry, vault];
    binding = [directory(modules), identify(entry, 'script'), directory(vault)];
  } else throw unavailable();
  const digest = sourceDigest(JSON.stringify(['stdio-v1', name, fingerprint, binary, args, env, identify(binary, 'binary'), binding]));
  return { home, binary, args, env, digest };
}

export function localMcp(source: ServerSource) {
  let launch: Plan;
  try { launch = plan(source); } catch { return; }
  const { digest } = launch;
  return { digest, async request(action: Action | undefined, signal: AbortSignal, check: () => void): Promise<unknown> {
    try {
      // The gateway selects and validates read-only tools. Preserve additional
      // restrictions of this exact declaration even if the request has changed.
      if (action && (!/^[\w.-]{1,128}$/.test(action.name) || !object(action.arguments) ||
          (source.value.enabled_tools && !source.value.enabled_tools.includes(action.name)) ||
          source.value.disabled_tools?.includes(action.name) || source.value.flow?.ask?.includes(action.name))) throw unavailable();
      const tool = action && structuredClone({ name: action.name, arguments: action.arguments });
      const verify = () => {
        check();
        if (signal.aborted || plan(source).digest !== digest) throw unavailable();
      };
      verify();
      const result = await exchange(launch, source.name, tool, signal, verify);
      verify();
      return result;
    } catch { throw unavailable(); } // Never forward server errors, paths, env or stderr.
  } };
}

async function exchange(launch: Plan, name: string, action: Action | undefined, signal: AbortSignal, verify: () => void) {
  const child = spawn(launch.binary, launch.args, {
    cwd: launch.home, detached: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'], env: launch.env,
  });
  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    child.stdin.destroy();
    child.stdout.destroy();
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }
  }
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  child.on('error', stop);
  child.stdin.on('error', stop);
  signal.addEventListener('abort', stop, { once: true });
  const timeout = setTimeout(stop, 30_000);
  let id = 0;
  function send(method: string, params: object) {
    verify();
    if (stopped) throw unavailable();
    const frame = JSON.stringify({ jsonrpc: '2.0', method, params, id: method === 'notifications/initialized' ? undefined : ++id });
    if (Buffer.byteLength(frame) > 128 * 1024) throw unavailable();
    child.stdin.write(frame + '\n');
  }
  try {
    send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'flow', version: '1' } });
    const chunks: Buffer[] = [], tools: unknown[] = [];
    const cursors = new Set<string>();
    let bytes = 0, total = 0;
    // One RPC in flight. Never accept server requests or unsolicited replies.
    for await (const chunk of child.stdout) {
      bytes += chunk.length;
      total += chunk.length;
      if (stopped || bytes > 2 * 1024 * 1024 || total > 8 * 1024 * 1024) throw unavailable();
      chunks.push(chunk);
      const newline = chunk.indexOf(10);
      if (newline < 0) continue;
      if (newline !== chunk.length - 1) throw unavailable();
      const message: unknown = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks)));
      chunks.length = bytes = 0;
      if (!object(message) || message.jsonrpc !== '2.0' || message.id !== id || 'error' in message ||
          'method' in message || !object(message.result)) throw unavailable();
      const result = message.result;
      if (id === 1) {
        if (typeof result.protocolVersion !== 'string' ||
            !['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'].includes(result.protocolVersion) ||
            !object(result.serverInfo) || typeof result.serverInfo.name !== 'string' ||
            (name === 'okno' && result.serverInfo.name !== 'okno') ||
            !object(result.capabilities) || !object(result.capabilities.tools)) throw unavailable();
        send('notifications/initialized', {});
        if (action) send('tools/call', action);
        else send('tools/list', {});
        continue;
      }
      if (result.isError !== undefined && result.isError !== false) throw unavailable();
      if (action) return result;
      if (!Array.isArray(result.tools) || result.tools.length + tools.length > 1024) throw unavailable();
      tools.push(...result.tools);
      const cursor = result.nextCursor;
      if (cursor == null) return tools;
      if (typeof cursor !== 'string' || !cursor.length || cursor.length > 2048 || cursors.has(cursor) || cursors.size >= 19)
        throw unavailable();
      cursors.add(cursor);
      send('tools/list', { cursor });
    }
    throw unavailable();
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', stop);
    stop();
    await closed;
  }
}
