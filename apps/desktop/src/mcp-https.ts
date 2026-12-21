import { lookup } from 'node:dns';
import type { IncomingMessage } from 'node:http';
import { request } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import * as tls from 'node:tls';
import { ExternalReadError } from '@flow/mcp';

type Data = Record<string, unknown>;
const object = (value: unknown): value is Data => !!value && typeof value === 'object' && !Array.isArray(value);
const unavailable = (status?: number) => new Error(status && status >= 300 ? 'MCP HTTP ' + status : 'MCP unavailable');
const versions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const local = new BlockList();
local.addSubnet('127.0.0.0', 8);
local.addSubnet('0.0.0.0', 8);
local.addSubnet('169.254.0.0', 16);
local.addAddress('::', 'ipv6');
local.addAddress('::1', 'ipv6');
local.addSubnet('fe80::', 10, 'ipv6');
const blocked = (address: string) => local.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
// Filter the addresses actually used for the connection, including IPv4-mapped IPv6.
export const guardedLookup: LookupFunction = (name, options, done) => lookup(name, options, (error, addresses, family) => {
  if (error || (typeof addresses === 'string' ? blocked(addresses) : addresses.some(a => blocked(a.address))))
    return done(unavailable(), '');
  done(null, addresses, family);
});

function endpoint(value: string) {
  if (!/^https:\/\/[^/@]+(?:\/|$)/.test(value) || /[?#\\\s]/.test(value) || !URL.canParse(value)) throw unavailable();
  const url = new URL(value);
  const host = url.hostname.replace(/^\[|\]$|\.+$/g, '');
  if (url.protocol !== 'https:' || url.username || url.password || /(^|\.)localhost$/.test(host) ||
      !host || (isIP(host) && blocked(host))) throw unavailable();
  return url;
}

// Only inspect explicit failures. A successful document can itself describe
// errors. Never send text, links or error data from a remote peer to the agent.
function failure(message: unknown) {
  if (typeof message === 'string') {
    const text = message.slice(0, 4096);
    if (/\binvalid_token\b|\b401\b.{0,64}\bunauthorized\b/i.test(text)) return new ExternalReadError('authorization');
    if (/\bquota (?:has been )?exceeded\b/i.test(text)) return new ExternalReadError('quota');
    if (/\bnot indexed\b/i.test(text) && /\bfigma[- ]mcp\b/i.test(text)) return new ExternalReadError('notIndexed');
  }
  return unavailable();
}

function result(text: string, id: number, stream = false) {
  const message: unknown = JSON.parse(text);
  if (!object(message) || message.jsonrpc !== '2.0') throw unavailable();
  if ('error' in message) {
    if (message.id !== id || 'method' in message || 'result' in message || !object(message.error) ||
        !Number.isInteger(message.error.code)) throw unavailable();
    throw failure(message.error.message);
  }
  if (stream && !('id' in message) && typeof message.method === 'string' && !('result' in message)) return;
  if (message.id !== id || 'method' in message || !object(message.result)) throw unavailable();
  return message.result;
}

// An SSE response may stay open after the matching result. Close it immediately
// instead of waiting for EOF. Never respond to requests initiated by a server.
async function receive(response: IncomingMessage, id: number, budget: { left: number }) {
  const type = response.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
  if (type !== 'application/json' && type !== 'text/event-stream') throw unavailable();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  const data: string[] = [];
  for await (const chunk of response) {
    budget.left -= chunk.length;
    if (budget.left < 0) throw unavailable();
    const part = decoder.decode(chunk, { stream: true });
    if (type === 'application/json' || !part.includes('\n')) { text += part; continue; }
    // Split just the new bytes, avoiding quadratic scans on a long event line.
    const lines = part.split('\n');
    lines[0] = text + lines[0];
    text = lines.pop()!;
    for (const raw of lines) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
      if (!line && data.length) {
        const event = data.join('\n');
        data.length = 0;
        if (!event) continue;
        const value = result(event, id, true);
        if (value) return value;
      }
    }
  }
  if (type !== 'application/json' || !response.complete) throw unavailable();
  return result(text + decoder.decode(), id)!;
}

// One reviewed endpoint, one short-lived MCP session, one inventory or one
// authorized call. No credential, HTTP response or server diagnostic in errors.
export type McpCredential = string | { context7: string };
export async function mcpHttps(url: string, credential: McpCredential | undefined,
  action: { name: string; arguments: Data } | undefined, signal: AbortSignal, check: () => void): Promise<unknown> {
  const target = endpoint(url);
  const oauth = typeof credential === 'object';
  if (oauth !== (url === 'https://mcp.context7.com/mcp/oauth')) throw unavailable();
  if (oauth && (typeof credential.context7 !== 'string' || !/^[!-~]{1,4096}$/.test(credential.context7))) throw unavailable();
  const headerValue = oauth ? 'Bearer ' + credential.context7 : credential;
  if (headerValue !== undefined && !/^(?:Bearer )?[!-~]{1,4096}$/.test(headerValue)) throw unavailable();
  // Keep the reviewed operation immutable during the asynchronous handshake.
  const operation = action && structuredClone({ name: action.name, arguments: action.arguments });
  const system = typeof tls.getCACertificates === 'function' ? tls.getCACertificates('system') : [];
  const ca = [...tls.rootCertificates, ...system];
  const abort = AbortSignal.any([signal, AbortSignal.timeout(35_000)]);
  const budget = { left: 4 * 1024 * 1024 };
  let next = 0;
  let session: string | undefined;
  let protocol = versions[0];
  function guard() {
    check();
    if (abort.aborted) throw unavailable();
  }
  async function post(method: string, params: Data): Promise<Data> {
    const id = method === 'notifications/initialized' ? undefined : ++next;
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    if (body.length > 128 * 1024) throw unavailable();
    const headers = {
      accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'content-length': body.length,
      'user-agent': 'Flow', ...(headerValue && { [oauth ? 'authorization' : 'x-litellm-api-key']: headerValue }),
      ...(method !== 'initialize' && { 'mcp-protocol-version': protocol }), ...(session && { 'mcp-session-id': session }),
    };
    guard();
    let response: IncomingMessage | undefined;
    try {
      response = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = request(target, { method: 'POST', headers, ca, minVersion: 'TLSv1.2', agent: false,
          rejectUnauthorized: true, signal: abort, lookup: guardedLookup }, resolve);
        req.once('error', reject);
        req.end(body);
      });
      const status = response.statusCode ?? 0;
      if (status === 401 || status === 403) throw new ExternalReadError('authorization');
      if (status < 200 || status >= 300) throw unavailable();
      const token = response.headers['mcp-session-id'];
      if (token !== undefined) {
        if (typeof token !== 'string' || !/^[!-~]{1,2048}$/.test(token) ||
            (method !== 'initialize' && token !== session)) throw unavailable();
        session = token;
      }
      if (!id) return {};
      if (status !== 200) throw unavailable();
      const value = await receive(response, id, budget);
      // Neither a session id nor an echoed key belongs in tools or model input.
      if (session || headerValue) {
        const content = JSON.stringify(value);
        for (const secret of [session, headerValue?.replace(/^Bearer /, '')]) {
          if (secret && content.includes(JSON.stringify(secret).slice(1, -1))) throw unavailable();
        }
      }
      return value;
    } catch (error) {
      if (error instanceof ExternalReadError) {
        guard();
        throw error;
      }
      throw unavailable(response?.statusCode);
    } finally { response?.destroy(); }
  }

  const init = await post('initialize', { protocolVersion: versions[0], capabilities: {}, clientInfo: { name: 'flow', version: '1' } });
  if (typeof init.protocolVersion !== 'string' || !versions.includes(init.protocolVersion) ||
      !object(init.capabilities) || !object(init.capabilities.tools)) throw unavailable();
  protocol = init.protocolVersion;
  await post('notifications/initialized', {});
  if (operation) {
    const reply = await post('tools/call', operation);
    guard();
    if (reply.isError === true && Array.isArray(reply.content)) {
      const first = reply.content[0];
      if (object(first) && first.type === 'text') throw failure(first.text);
    }
    if (reply.isError !== undefined && reply.isError !== false) throw unavailable();
    return reply;
  }
  const cursors = new Set<string>();
  const tools: Data[] = [];
  let cursor: string | undefined;
  do {
    const page = await post('tools/list', cursor ? { cursor } : {});
    guard();
    if (!Array.isArray(page.tools) || page.tools.length + tools.length > 1024) throw unavailable();
    for (const tool of page.tools) {
      if (!object(tool) || typeof tool.name !== 'string' || !object(tool.inputSchema)) throw unavailable();
      const { name, description, inputSchema, annotations } = tool;
      tools.push({ name, description, inputSchema, annotations });
    }
    const nextCursor = page.nextCursor;
    if (nextCursor == null) break;
    if (typeof nextCursor !== 'string' || !nextCursor || nextCursor.length > 4096 ||
        cursors.has(nextCursor) || cursors.size >= 15) throw unavailable();
    cursor = nextCursor;
    cursors.add(cursor);
  } while (cursor);
  return tools;
}
