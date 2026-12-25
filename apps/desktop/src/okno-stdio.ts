import { spawn } from 'node:child_process';
import { userInfo } from 'node:os';

interface Search {
  binary: string;
  config: string;
  home: string;
  after: string;
  before: string;
  signal: AbortSignal;
  authorized: () => boolean;
}
interface Found { messages: unknown[]; partial: boolean }

const protocolVersion = '2025-06-18';
const pageSize = 50;
const limit = 1000;
const unavailable = () => new Error('Inbox search unavailable');
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

// This private client calls one read-only operation. No tools, commands or
// arguments from the workflow, agent or imported server declaration are run.
export async function searchReadInbox(input: Search): Promise<Found> {
  try { return await search(input); }
  catch { throw unavailable(); } // Never forward process errors, paths, server diagnostics or mail data.
}

async function search({ binary, config, home, after, before, signal, authorized }: Search): Promise<Found> {
  if (signal.aborted || !authorized()) throw unavailable();
  const child = spawn(binary, ['tools', 'okno', 'mcp', 'serve', '--confirm', '--config', config], {
    cwd: home, detached: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
    env: { HOME: home, USER: userInfo().username, PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      LANG: 'en_US.UTF-8', TZ: 'Europe/Moscow' },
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
  const timeout = setTimeout(stop, 120_000);
  let id = 0;
  function check() {
    if (stopped || signal.aborted || !authorized()) throw unavailable();
  }
  function send(method: 'initialize' | 'notifications/initialized' | 'tools/call', params: object) {
    check();
    const request = { jsonrpc: '2.0', method, params, id: method === 'notifications/initialized' ? undefined : ++id };
    child.stdin.write(JSON.stringify(request) + '\n');
  }
  try {
    send('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'flow', version: '1' } });
    const messages: unknown[] = [];
    let cursor = 0, bytes = 0, total = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of child.stdout) {
      // Exactly one JSON line per outstanding request. Bound both individual
      // frames and the total raw data, including duplicate text-only content.
      bytes += chunk.length;
      total += chunk.length;
      if (bytes > 2 * 1024 * 1024 || total > 8 * 1024 * 1024) throw unavailable();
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
        if (result.protocolVersion !== protocolVersion || !object(result.serverInfo) || result.serverInfo.name !== 'okno' ||
            !object(result.capabilities) || !object(result.capabilities.tools)) throw unavailable();
        send('notifications/initialized', {});
      } else {
        check();
        const page = result.structuredContent;
        if ((result.isError !== undefined && result.isError !== false) || !object(page) ||
            !Array.isArray(page.messages) || page.messages.length > pageSize || typeof page.capped !== 'boolean') throw unavailable();
        messages.push(...page.messages);
        const next = page.next_cursor;
        if (page.capped || next == null) return { messages, partial: page.capped };
        if (typeof next !== 'number' || next <= cursor || next !== messages.length) throw unavailable();
        if (next >= limit || id > limit / pageSize) return { messages, partial: true };
        cursor = next;
      }
      send('tools/call', { name: 'search_mail',
        arguments: { folder: 'inbox', state: 'read', after, before, limit: pageSize, ...(cursor && { cursor }) } });
    }
    throw unavailable();
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', stop);
    stop();
    await closed;
  }
}
