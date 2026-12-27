import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor, type Redactor } from '@flow/logging';
import type { ToolRefusal, UpstreamClient } from '@flow/mcp';
import { upstreamPool } from '@flow/mcp-gateway/pool';
import type { ServerCard, ServerDirectory, ServerOutcome } from '@flow/shared';
import { mcpServers, type McpServers, type ServerQuestion, type ServersOptions } from './mcp-servers';
import { memoryVault, type Vault } from './secrets';

type Message = { id?: number; method: string; params?: { name?: string } };
type HttpOptions = { key?: string; signIn?: boolean; refresh?: boolean; lost?: string; port?: number; requests?: Message[]; tools?: object[]; collection?: 'catalog' };
type HttpServer = { url: string; requests: Message[]; tokens: Set<string>; secrets: Set<string>; close(): Promise<void> };
export const { httpServer, programFile, tools: testTools } = await import(join(import.meta.dirname, '../e2e/support/mcp-server.mjs')) as {
  httpServer(options?: HttpOptions): Promise<HttpServer>; programFile(name: string, ...args: string[]): string; tools: object[];
};

type Action = 'connect' | 'disable' | 'remove' | 'setKey' | 'authenticate';
export interface ServerFixture {
  home: string; db: Storage; readonly redactor: Redactor; vault: Vault; readonly servers: McpServers; upstream: NonNullable<ServersOptions['upstream']>;
  /** What the keychain holds. */
  saved(): Record<string, string>;
  /** What the test decides for the person and the system: the account, their answer, and what happens while the window is open. */
  state: { user?: string; online: boolean; approve: boolean; questions: ServerQuestion[]; during?: () => void };
  user(): string;
  list(): ServerDirectory;
  card(path?: string): ServerCard;
  write(text: string, file?: string): void;
  /** What a button of the window does with the row it shows. */
  act(name: Action, more?: object, card?: ServerCard): Promise<ServerOutcome>;
  /** The same files, records and keys, no connections. `fresh`: nothing is known to the redactor either. */
  restart(fresh?: boolean): void;
  close(): Promise<void>;
}
/** For tests: the registry of servers over the real connections of the gateway, in a home of its own (S8-06). */
export async function serverFixture(options: { mode?: 'replay' | 'live'; teams?: ServersOptions['teams'];
  /** Where programs are looked for. */ path?: (home: string) => string;
  /** The process of the gateway instead of its connections alone. */ upstream?: ServersOptions['upstream'] } = {}): Promise<ServerFixture> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'flow-servers-')));
  for (const name of ['state', 'backups', 'workflows', 'mcp']) mkdirSync(join(home, name));
  const db = await openStorage(home, { migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations'), mode: options.mode ?? 'replay' });
  let redactor: Redactor, inner: Vault;
  const kept = new Map<string, string>();
  function unlock() {
    redactor = createRedactor();
    inner = memoryVault(name => name.startsWith('live-mcp.'), redactor);
    for (const [name, value] of kept) void inner.put(name, value);
  }
  unlock();
  const vault: Vault = { ...inner!, resolve: (...args) => inner.resolve(...args),
    put(name, value) { kept.set(name, value); return inner.put(name, value); }, remove(name) { kept.delete(name); return inner.remove(name); } };
  const state: ServerFixture['state'] = { user: 'a'.repeat(64), online: true, approve: true, questions: [] };
  const pools: { close(): Promise<void> }[] = [];
  let current: NonNullable<ServersOptions['upstream']>;
  function start() {
    const pool = upstreamPool({ loopback: true, events: {
      session: (connection, session) => { servers.renewed(connection, session); }, changed: connection => { void servers.listed(connection); } } });
    pools.push(pool);
    const upstream: Pick<UpstreamClient, 'request' | 'release'> = {
      release: connection => { void pool.release(connection); },
      async request(input, { signal, check, browser }) {
        let refused: ToolRefusal | undefined;
        const answer = await pool.request(input, { signal, browser: url => { void browser?.(url); }, confirm: () => {
          try { check?.(); return Promise.resolve(true); } catch (error) { refused = error as ToolRefusal; return Promise.resolve(false); }
        } });
        if (refused) throw refused;
        return answer;
      },
    };
    current = options.upstream ?? upstream;
    const servers = mcpServers({ home, db, redactor, vault, upstream: current, teams: options.teams, person: { home, env: { PATH: options.path?.(home) ?? process.env.PATH } },
      owner: generation => generation === undefined || generation === 7 ? state.user : undefined, online: () => state.online,
      confirm(question) { state.questions.push(question); state.during?.(); return Promise.resolve(state.approve); },
      // The person's browser follows the redirects of the provider.
      open: url => fetch(url).then(() => undefined), changed: () => { /* No window. */ } });
    return servers;
  }
  let servers = start();
  const user = () => state.user!;
  const list = () => servers.handlers['mcp.list']!({ generation: 7 }) as ServerDirectory;
  const card = (path = 'mcp/docs.toml') => {
    const found = list().items.find(item => item.path === path);
    if (!found) throw new Error('No server in ' + path);
    return found;
  };
  return {
    home, db, vault, state, user, list, card,
    get servers() { return servers; },
    get redactor() { return redactor; },
    get upstream() { return current; },
    saved: () => Object.fromEntries(kept),
    restart(fresh) { servers.cancel(); if (fresh) unlock(); servers = start(); },
    write: (text, file = 'docs.toml') => { writeFileSync(join(home, 'mcp', file), text); },
    act(name, more = {}, { path, revision, digest } = card()) {
      const run = servers.handlers[`mcp.${name}`] as (input: object) => Promise<ServerOutcome>;
      return run({ path, revision, digest, generation: 7, ...more });
    },
    async close() {
      servers.cancel();
      await Promise.all(pools.map(pool => pool.close()));
      db.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}
