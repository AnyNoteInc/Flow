import { constants, fstatSync, openSync, closeSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { headerSecret, sourceDigest, type ServerSource } from '@flow/config';
import type { Vault } from './secrets';

function privateText(path: string) {
  if (realpathSync(path) !== path) throw new Error('Untrusted credential source');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() ||
        stat.mode & 0o077 || stat.size > 65536) throw new Error('Untrusted credential source');
    const data = readFileSync(fd);
    try {
      if (data.length !== stat.size) throw new Error('Credential changed');
      return new TextDecoder('utf-8', { fatal: true }).decode(data);
    } finally { data.fill(0); }
  } finally { closeSync(fd); }
}

// Import on a human's discovery request only. No shell helper, environment
// expansion or arbitrary file lookup. A grant cannot move a key to another URL.
export function importHeader(source: ServerSource, root = join(homedir(), '.config/opencode')) {
  const { name, value } = source;
  const scheme = value.flow?.header_scheme;
  if (!('url' in value) || !scheme || !value.flow?.header || value.enabled === false ||
      value.flow.token !== headerSecret(name, value.url, scheme)) throw new Error('MCP binding mismatch');
  const mcp = JSON.parse(privateText(join(root, 'opencode.json'))).mcp;
  const servers = mcp.servers ?? mcp;
  const record = Object.hasOwn(servers, name) && servers[name];
  if (!record || record.url !== value.url || record.disabled || record.enabled === false ||
      Object.keys(record.headers).length !== 1) throw new Error('MCP endpoint changed');
  const ref = record.headers['x-litellm-api-key'];
  const prefix = scheme === 'raw' ? '{file:' : 'Bearer {file:';
  if (typeof ref !== 'string' || !ref.startsWith(prefix) || !ref.endsWith('}')) throw new Error('MCP reference');
  const path = resolve(root, ref.slice(prefix.length, -1));
  const file = scheme === 'raw' ? 'perry-mcp.key' : 'perry-opencode.key';
  if (path !== join(root, 'secrets', file)) throw new Error('Unsupported credential');
  const valueOnly = privateText(path).trim();
  if (!/^[\x21-\x7e]{1,4096}$/.test(valueOnly) || /[{}]/.test(valueOnly)) throw new Error('Invalid header');
  return valueOnly;
}

export async function mcpHeader(source: ServerSource, user: string, vault: Vault, discover: boolean, check: () => void, root?: string) {
  const { value, name } = source;
  const flow = value.flow;
  if (!('url' in value) || !flow?.header_scheme || !flow.header ||
      flow.token !== headerSecret(name, value.url, flow.header_scheme)) throw new Error('MCP binding mismatch');
  // The file binds the destination. The internal vault slot additionally
  // binds the ChatGPT owner, so another login cannot replace this grant's key.
  const key = 'live-mcp.' + sourceDigest(JSON.stringify([user, flow.token]));
  const ref = '$' + '{secret:' + key + '}';
  check();
  if (discover) {
    const clear = importHeader(source, root);
    check();
    if (await vault.put(key, clear) !== ref) throw new Error('MCP credential unavailable');
    check();
  }
  const raw = await vault.resolve(ref, new Set([key]));
  check();
  if (typeof raw !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(raw)) throw new Error('MCP credential unavailable');
  return (flow.header_scheme === 'raw' ? '' : 'Bearer ') + raw;
}
