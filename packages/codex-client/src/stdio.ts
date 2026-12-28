import { spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import type { Transport } from './rpc.js';

export interface ServerOptions {
  binary: string;
  home: string;
  cwd: string;
  profile: string;
  gatewayToken?: string;
  // S6-17.3e4: the core's permission for this one process of tools. The profile maps these variables to gateway headers.
  lease?: { grantToken: string; threadId: string; session: string };
  /** Settings of this one process, as arguments: the runtime of Computer Use (S8-08). */
  settings?: readonly string[];
  credentials?: 'keyring' | 'ephemeral';
  /** S7-06: a server for terminals only: no sign-in, memory or MCP servers of the chat profile. */
  bare?: boolean;
}

export function stdioTransport(options: ServerOptions): Transport {
  const { binary, home, cwd, profile } = options;
  // Repeat on every restart. A directory could have been replaced since setup.
  const state = dirname(home);
  const root = dirname(state);
  if (![join(root, 'state', 'codex'), join(root, 'state', 'codex-runs')].includes(home) || cwd !== join(root, 'workspace', 'chat') ||
      profile !== join(state, 'codex-profile') ||
      ![root, state, home, profile, join(profile, 'tmp'), dirname(cwd), cwd].every(path => lstatSync(path).isDirectory()) ||
      !lstatSync(join(home, 'config.toml')).isFile() || !lstatSync(binary).isFile()) {
    throw new Error('Недопустимый путь к профилю или серверу Codex.');
  }
  // Pass through the network environment, never developer credentials or CODEX_* overrides.
  // Security.framework resolves the default keychain from the OS account's
  // home on macOS. Codex configuration, workspace and scratch files stay separate.
  const systemKeychain = process.platform === 'darwin' && options.credentials === 'keyring';
  const env: NodeJS.ProcessEnv = {
    HOME: systemKeychain ? userInfo().homedir : profile, USERPROFILE: profile, CODEX_HOME: home,
    XDG_CONFIG_HOME: join(profile, 'config'), XDG_DATA_HOME: join(profile, 'data'),
    XDG_CACHE_HOME: join(profile, 'cache'), XDG_STATE_HOME: join(profile, 'state'),
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    TMPDIR: join(profile, 'tmp'), TMP: join(profile, 'tmp'), TEMP: join(profile, 'tmp'),
  };
  if (options.gatewayToken) env.FLOW_GATEWAY_TOKEN = options.gatewayToken;
  if (options.lease && options.gatewayToken) {
    env.FLOW_LEASE = options.lease.grantToken;
    env.FLOW_LEASE_THREAD = options.lease.threadId;
    env.FLOW_LEASE_SESSION = options.lease.session;
  }
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'LANG', 'LC_ALL', 'HTTPS_PROXY', 'HTTP_PROXY',
    'NO_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const bypass = [env.NO_PROXY, process.env.no_proxy, '127.0.0.1', 'localhost', '::1'].filter(Boolean).join(',');
  env.NO_PROXY = env.no_proxy = bypass;
  const args = ['app-server', '--stdio', '--strict-config'];
  // Said again on the command line: a changed config.toml would not bring a plugin back.
  args.push('-c', 'features.plugins=false', '-c', 'features.computer_use=false');
  if (options.settings) args.push(...options.settings);
  if (options.bare) args.push('-c', 'cli_auth_credentials_store="ephemeral"', '-c', 'features.memories=false', '-c', 'mcp_servers={}');
  const child = spawn(binary, args, {
    cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  let exited = false;
  const exit = new Promise<void>(resolve => {
    const done = () => { exited = true; resolve(); };
    child.once('close', done);
    child.once('error', () => { if (!child.pid) done(); });
  });

  return {
    pid: child.pid,
    start(receive, closed) {
      child.once('error', closed);
      child.once('close', closed);
      child.stdin.on('error', closed);
      child.stdout.on('error', closed);
      child.stdout.setEncoding('utf8');
      let partial = '';
      child.stdout.on('data', (chunk: string) => {
        partial += chunk;
        let index;
        while ((index = partial.indexOf('\n')) !== -1) {
          const line = partial.slice(0, index);
          partial = partial.slice(index + 1);
          if (!line.trim()) continue;
          try { receive(JSON.parse(line)); } catch { closed(); child.kill(); return; }
        }
        if (partial.length > 16 * 1024 * 1024) { closed(); child.kill(); }
      });
    },
    send(message) {
      if (!child.stdin.writable) throw new Error('Transport closed');
      child.stdin.write(JSON.stringify(message) + '\n');
    },
    async close() {
      if (exited) return;
      child.stdin.end();
      const kill = setTimeout(() => { if (child.pid && !exited) child.kill('SIGKILL'); }, 2500);
      try { await exit; } finally { clearTimeout(kill); }
    },
  };
}
