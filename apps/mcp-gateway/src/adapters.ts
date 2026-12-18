import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, realpathSync } from 'node:fs';
import { isDeepStrictEqual, TextDecoder } from 'node:util';
import { z } from 'zod';
import {
  correctRecipient, demoEndpoint, manifests, parseOperation, program, protocolVersion, records, serverIntegrity, supportedTool,
} from '@flow/mcp';
import { upstreamRequest, type UpstreamAnswer, type UpstreamRequest } from '@flow/shared';

const maximum = 32 * 1024;
type Message = { jsonrpc: '2.0'; id?: number; method: string; params?: object };
interface Channel {
  exchange(message: Message): Promise<string | undefined>;
  close(): Promise<void>;
}
interface Options {
  binary?: { path: string; sha256: string };
  post?: (url: string, body: Message, signal: AbortSignal, credential?: string) => Promise<{ status: number; url: string; body?: string }>;
  timeout?: number;
}

function reject(): never { throw new Error('Peer unavailable'); }

function binaryCheck(binary: Options['binary']) {
  let verified: string | undefined;
  return async function verify(signal: AbortSignal) {
    if (!binary) return reject();
    const { path, sha256 } = binary;
    function inspect() {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.nlink !== 1 || realpathSync(path) !== path || stat.size > 256 * 1024 * 1024) return reject();
      return JSON.stringify([stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
    }
    const before = inspect();
    if (before !== verified) {
      const sum = createHash('sha256');
      for await (const chunk of createReadStream(path, { signal })) sum.update(chunk);
      if (sum.digest('hex') !== sha256 || inspect() !== before) return reject();
      verified = before;
    }
    signal.throwIfAborted();
    return path;
  };
}

function local(node: string, input: UpstreamRequest, signal: AbortSignal): Channel {
  if (input.server.scripts.length !== 1 || input.server.scripts[0]?.digest !== serverIntegrity ||
      input.server.scripts[0].path !== 'flow-search.cjs') return reject();
  // Only the immutable, reviewed sample is executed. No shell or source program
  // from the user's repository or server declaration can enter the argument list.
  const child = spawn(node, ['--permission', '--no-addons', '--disable-proto=throw', '--max-old-space-size=32',
    '-e', program, '--', ...input.server.args], {
    shell: false, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, cwd: process.cwd(),
    env: { ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }),
      ...(input.credential && { FLOW_DEMO_KEY: input.credential }) },
  });
  let waiting: { done: (value: string) => void; fail: () => void } | undefined;
  let dead = false;
  let buffer = Buffer.alloc(0);
  function terminate() {
    dead = true;
    waiting?.fail();
    waiting = undefined;
    if (child.pid && child.exitCode === null) child.kill('SIGKILL');
  }
  const closed = new Promise<void>(resolve => {
    child.once('close', () => { terminate(); resolve(); });
    child.once('error', () => { terminate(); if (!child.pid) resolve(); });
  });
  child.stdin.on('error', terminate);
  child.stdout.on('error', terminate);
  child.stdout.on('data', (data: Buffer) => {
    if (!waiting || data.byteLength + buffer.length > maximum) return terminate();
    buffer = Buffer.concat([buffer, data]);
    const newline = buffer.indexOf(10);
    if (newline < 0) return;
    if (newline !== buffer.length - 1) return terminate();
    try { waiting.done(new TextDecoder('utf8', { fatal: true }).decode(buffer)); }
    catch { terminate(); }
    waiting = undefined;
    buffer = Buffer.alloc(0);
  });
  signal.addEventListener('abort', terminate, { once: true });
  if (signal.aborted) terminate();
  return {
    async exchange(message) {
      if (dead || waiting) return reject();
      const data = JSON.stringify(message) + '\n';
      if (!message.id) { child.stdin.write(data); return; }
      return new Promise<string>((done, fail) => {
        waiting = { done, fail: () => fail(new Error('Transport closed')) };
        child.stdin.write(data);
      });
    },
    async close() {
      signal.removeEventListener('abort', terminate);
      terminate();
      await closed;
    },
  };
}

// No network implementation is installed. Only this synthetic HTTPS transport
// and explicit in-memory test doubles can handle the two permitted origins.
async function simulate(url: string, message: Message) {
  const { id, method } = message;
  const issue = url === 'https://catalog.invalid/mcp' ? records.catalog : records.billing;
  if (method === 'notifications/initialized') return { status: 202, url };
  const call = message.params as { name: string; arguments: Record<string, unknown> };
  if (method === 'tools/call' && call.name === 'add_comment' && call.arguments.target !== issue.id) return reject();
  const data = method === 'tools/call' && call.name === 'search'
    ? { items: [issue].filter(row => (row.id + ' ' + row.title).toLowerCase().includes(String(call.arguments.query).toLowerCase())) }
    : { target: issue.id, simulated: true };
  const result = method === 'initialize' ? { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'flow-search', version: '1' } } :
    method === 'tools/list' ? { tools: manifests } : { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
  return { status: 200, url, body: JSON.stringify({ jsonrpc: '2.0', id, result }) };
}

function remote(input: UpstreamRequest, signal: AbortSignal, post: NonNullable<Options['post']>): Channel {
  const url = input.server.target;
  return {
    async exchange(message) {
      signal.throwIfAborted();
      const reply = await post(url, message, signal, input.credential);
      if (reply.url !== url || (!message.id && reply.body !== undefined && reply.body !== '') || reply.status !== (message.id ? 200 : 202)) return reject();
      return reply.body;
    },
    close: async () => {},
  };
}

const initialized = z.strictObject({
  protocolVersion: z.literal(protocolVersion),
  capabilities: z.strictObject({ tools: z.strictObject({}) }),
  serverInfo: z.strictObject({ name: z.literal('flow-search'), version: z.literal('1') }),
});
const response = z.strictObject({
  content: z.tuple([z.strictObject({ type: z.literal('text'), text: z.string().max(2000) })]),
  structuredContent: z.record(z.string(), z.unknown()),
});

async function session(peer: Channel, input: UpstreamRequest, signal: AbortSignal, confirm: () => Promise<boolean>): Promise<UpstreamAnswer> {
  let seq = 0;
  async function rpc(method: string, params: object) {
    signal.throwIfAborted();
    const id = ++seq;
    const raw = await peer.exchange({ jsonrpc: '2.0', method, params, id });
    signal.throwIfAborted();
    if (!raw || Buffer.byteLength(raw) > maximum || (input.credential && raw.includes(input.credential))) return reject();
    return z.strictObject({ jsonrpc: z.literal('2.0'), id: z.literal(id), result: z.unknown() }).parse(JSON.parse(raw)).result;
  }
  initialized.parse(await rpc('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'flow', version: '1' } }));
  await peer.exchange({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const listing = await rpc('tools/list', {});
  if (!isDeepStrictEqual(listing, { tools: manifests })) return reject();
  if (!input.action) return { type: 'inventory', names: manifests.map(item => item.name) };
  if (!await confirm()) return reject();
  signal.throwIfAborted();
  const result = response.parse(await rpc('tools/call', input.action));
  const data = result.structuredContent;
  const expected = input.server.args[1] === 'catalog' || input.server.target === 'https://catalog.invalid/mcp' ?
    records.catalog : records.billing;
  const allowed = input.action.name === 'search' ? [{ items: [] }, { items: [expected] }] :
    [{ target: input.action.arguments.target, simulated: true }];
  if (!allowed.some(value => isDeepStrictEqual(value, data)) || result.content[0].text !== JSON.stringify(data))
    return reject();
  return { type: 'result', data };
}

export function upstreamPool(options: Options) {
  const binary = binaryCheck(options.binary);
  const active = new Map<string, AbortController>();
  const jobs = new Set<Promise<UpstreamAnswer>>();
  let closing = false;
  async function start(input: UpstreamRequest, abort: AbortSignal, confirm: () => Promise<boolean>): Promise<UpstreamAnswer> {
    const { server, action, allow } = upstreamRequest.parse(input);
    if (closing || abort.aborted || !demoEndpoint(server) || active.size >= 3 || active.has(server.name) ||
        !!(server.credentials || server.environment.length) !== !!input.credential) return reject();
    if (action) {
      if (!correctRecipient(server, action) || !supportedTool(action.name) || !allow.includes(action.name) || server.disabled.includes(action.name) ||
          (server.requested && !server.requested.includes(action.name))) return reject();
      parseOperation(action.name, action.arguments);
    } else if (allow.length) return reject();
    const controller = new AbortController();
    const signal = AbortSignal.any([abort, controller.signal, AbortSignal.timeout(options.timeout ?? 5000)]);
    active.set(server.name, controller);
    try {
      const peer = server.transport === 'stdio' ? local(await binary(signal), input, signal) :
        remote(input, signal, options.post ?? simulate);
      try {
        // Never retry an action, even on ambiguous failures. A later, fresh
        // request establishes its own connection after the failed one closes.
        const timeout = new Promise<never>((_, fail) => {
          const stop = () => fail(new Error('Expired'));
          signal.addEventListener('abort', stop, { once: true });
          if (signal.aborted) stop();
        });
        return await Promise.race([session(peer, input, signal, confirm), timeout]);
      } finally { await peer.close(); }
    } finally { active.delete(server.name); }
  }
  function request(raw: UpstreamRequest, signal: AbortSignal, confirm: () => Promise<boolean> = async () => false) {
    const job = start(structuredClone(raw), signal, confirm).catch((): UpstreamAnswer => ({ type: 'unavailable' }));
    jobs.add(job);
    return job.finally(() => jobs.delete(job));
  }
  async function close() {
    closing = true;
    for (const controller of active.values()) controller.abort();
    await Promise.allSettled(jobs);
  }
  return { request, close };
}
