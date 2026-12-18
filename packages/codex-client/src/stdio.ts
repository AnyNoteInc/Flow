import { spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Transport } from './rpc.js';

export interface ServerOptions {
  binary: string;
  home: string;
  cwd: string;
  profile: string;
  gatewayToken?: string;
}

export function stdioTransport(options: ServerOptions): Transport {
  const { binary, home, cwd, profile } = options;
  // Repeat on every restart. A directory could have been replaced since setup.
  const state = dirname(home);
  const root = dirname(state);
  if (home !== join(root, 'state', 'codex') || cwd !== join(root, 'workspace', 'chat') ||
      profile !== join(state, 'codex-profile') ||
      ![root, state, home, profile, join(profile, 'tmp'), dirname(cwd), cwd].every(path => lstatSync(path).isDirectory()) ||
      !lstatSync(join(home, 'config.toml')).isFile() || !lstatSync(binary).isFile()) {
    throw new Error('Недопустимый путь к профилю или серверу Codex.');
  }
  // Pass through the network environment, never developer credentials or CODEX_* overrides.
  const env: NodeJS.ProcessEnv = { HOME: profile, USERPROFILE: profile, CODEX_HOME: home,
    TMPDIR: join(profile, 'tmp'), TMP: join(profile, 'tmp'), TEMP: join(profile, 'tmp') };
  if (options.gatewayToken) env.FLOW_GATEWAY_TOKEN = options.gatewayToken;
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'LANG', 'LC_ALL', 'HTTPS_PROXY', 'HTTP_PROXY',
    'NO_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const bypass = [env.NO_PROXY, process.env.no_proxy, '127.0.0.1', 'localhost', '::1'].filter(Boolean).join(',');
  env.NO_PROXY = env.no_proxy = bypass;
  const child = spawn(binary, ['app-server', '--stdio', '--strict-config'], {
    cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  let exited = false;
  const exit = new Promise<void>(resolve => child.once('close', () => { exited = true; resolve(); }));

  return {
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
      const kill = setTimeout(() => child.kill('SIGKILL'), 2500);
      await exit;
      clearTimeout(kill);
    },
  };
}
