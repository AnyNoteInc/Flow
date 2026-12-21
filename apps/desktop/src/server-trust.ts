import { demoEndpoint, supportedTool } from '@flow/mcp';
import { pinnedDirectory, readServerSources, sourceDigest, type ServerSource } from '@flow/config';
import type { Storage } from '@flow/db';
import type { Redactor } from '@flow/logging';
import {
  secretRef, serverCard, serverDirectory, serverSnapshot, type ServerCard, type ServerDecision, type UpstreamAction,
  type ServerSnapshot, type SourceIssue,
} from '@flow/shared';
import type { TeamPackages } from './team-packages';
import type { Handlers } from './gateway';

export interface Discovery {
  integrity: string;
  discover(server: ServerSnapshot, signal: AbortSignal, check: () => void): Promise<string[]>;
  invoke?(card: ServerCard, action: UpstreamAction, signal: AbortSignal, check: () => void): Promise<Record<string, unknown>>;
}


function declaration(input: ServerSource, integrity?: string) {
  const { name, value, origin } = input;
  const { flow } = value;
  if ([flow?.token, ...('command' in value ? Object.values(value.env ?? {}) : [])].some(ref => ref?.startsWith('${secret:mcp.')))
    throw new Error('Bound credential not supported');
  const options = {
    name, origin, requested: value.enabled_tools ?? null, disabled: value.disabled_tools ?? [],
    ask: flow?.ask ?? [], roles: flow?.agents ?? [], projects: origin.kind === 'repo' ? [origin.key] : flow?.projects ?? [], workflows: flow?.workflows ?? [],
    credentials: flow?.token,
  };
  if ('url' in value) {
    const url = new URL(value.url);
    if (url.search || url.hash || url.username || url.password) throw new Error('Unreviewable URL');
    return serverSnapshot.parse({ ...options, transport: 'https', target: value.url, args: [], environment: [], scripts: [] });
  }
  if (!/^[A-Za-z0-9][a-zA-Z0-9_.-]{0,63}$/.test(value.command)) throw new Error('Unreviewable program');
  const environment = Object.entries(value.env ?? {}).map(([key, ref]) => ({ name: key, ref: secretRef.parse(ref) }));
  return serverSnapshot.parse({ ...options, transport: 'stdio', target: value.command, args: value.args ?? [], environment,
    scripts: value.command === 'flow-search' && integrity ? [{ path: 'flow-search.cjs', digest: integrity }] : [] });
}
function strings(value: unknown): string[] {
  return typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];
}

export function serverTrust(home: string, db: Storage, owner: (generation?: number) => string | undefined,
  redactor: Redactor, changed: () => void, connector?: Discovery, teams?: Pick<TeamPackages, 'servers'>) {
  const root = pinnedDirectory(home);
  const calls = new Map<AbortController, () => void>();
  function recheck() {
    for (const [controller, check] of calls) {
      try { check(); } catch { controller.abort(); }
    }
  }
  const inFlight = new Map<string, AbortController>();
  function scan(user: string) {
    const integrity = connector?.integrity;
    const store = db.confirmations(user, 'mcp');
    const sources = readServerSources(home, redactor.containsSecret, { kind: 'user' }, root);
    const errors: SourceIssue[] = [...sources.errors];
    if (teams) {
      const library = teams.servers(user);
      const names = new Set(sources.entries.map(item => item.name));
      errors.push(...library.errors);
      // Keep project overrides ahead of broader aliases even near the hard
      // server limit. An unrelated syntax error suspends lower layers without
      // revoking approvals for their intact, versioned declarations.
      const preferred = [
        ...library.entries.filter(entry => entry.origin.kind === 'repo'),
        ...sources.entries,
        ...library.entries.filter(entry => entry.origin.kind === 'team' && !names.has(entry.name)),
      ];
      for (const entry of preferred.slice(64))
        errors.push({ path: entry.path, line: 1, retained: false, message: 'В профиле доступно до 64 серверов.' });
      sources.entries = preferred.slice(0, 64);
    }

    const valid: { path: string; digest: string; server: ServerSnapshot; usable: boolean }[] = [];
    for (const source of sources.entries) {
      const { path, name } = source;
      try {
        if (sources.entries.filter(row => row.name === name && (source.origin.kind === 'repo'
          ? row.origin.kind === 'repo' && row.origin.key === source.origin.key : row.origin.kind !== 'repo')).length !== 1) throw new Error('Duplicate server');
        const server = declaration(source, integrity);
        if (strings(server).some(value => redactor.containsSecret(secretRef.safeParse(value).success ? value.slice(9, -1) : value))) throw new Error('Unsafe fields');
        const usable = source.value.enabled !== false && !source.value.flow?.desktop_only && !source.value.flow?.header && demoEndpoint(server) &&
          [...(server.requested ?? []), ...server.disabled, ...server.ask].every(supportedTool);
        if (!usable) {
          // Never echo unknown argv, environment contents or addresses to a web view.
          server.target = 'Источник вне учебного каталога';
          server.args = []; server.credentials = undefined; server.environment = []; server.scripts = [];
        }
        valid.push({ path, digest: sourceDigest(JSON.stringify([source.fingerprint, server, integrity])), server, usable });
      } catch {
        errors.push({ path, retained: false, line: 1, message: 'Проверьте имя, права и набор инструментов. Имена серверов должны различаться.' });
      }
    }
    store.observe(valid);
    const items = valid.map<ServerCard>(({ path, server, usable }) => {
      const entry = store.read(path)!;
      const known = server.requested ?? entry.inventory;
      const tools = known?.filter(tool => !server.disabled.includes(tool)) ?? [];
      const status = server.origin.kind === 'team' && sources.errors.length ? 'offline' : !usable || (known && (!tools.length || !tools.every(supportedTool))) ? 'unsupported' :
        !known ? 'unknown' : entry.approved ? 'approved' : entry.revoked ? 'revoked' : 'pending';
      return serverCard.parse({ ...entry.ref, status, server, tools });
    });
    for (const error of errors) error.retained = !!store.read(error.path);
    return serverDirectory.parse({ items, errors: errors.slice(0, 128) });
  }
  function current(generation: number) {
    const user = owner(generation);
    if (!user || db.runs.mode !== 'replay') throw new Error('MCP unavailable');
    return user;
  }
  function peek(input: ServerDecision) {
    const user = current(input.generation);
    const card = scan(user).items.find(item => item.path === input.path);
    if (!card || card.revision !== input.revision || card.digest !== input.digest)
      throw new Error('Server changed');
    return { card, user };
  }
  async function decide(input: ServerDecision) {
    const { user, card } = peek(input);
    const { action, path, digest } = input;
    let revision = input.revision;
    const controller = new AbortController();
    if (inFlight.has(path)) throw new Error('Review busy');
    inFlight.set(path, controller);
    try {
      let inventory: string[] | undefined;
      if (action === 'discover') {
        if (card.status !== 'unknown' || !connector) throw new Error('Discovery disabled');
        // Spend the one-use decision before crossing the process boundary.
        db.confirmations(user, 'mcp').decide({ path, revision, digest }, 'inspect');
        revision++;
        inventory = await connector.discover(card.server, controller.signal, () => {
          if (peek({ ...input, revision }).user !== user) throw new Error('Changed session');
        });
        if (!inventory.length || inventory.some(name => !supportedTool(name)) || new Set(inventory).size !== inventory.length ||
            peek({ ...input, revision }).user !== user) throw new Error('Untrusted inventory');
      } else if (action === 'approve' ? !['pending', 'revoked'].includes(card.status) : card.status !== 'approved') {
        throw new Error('Invalid decision');
      }
      controller.signal.throwIfAborted();
      db.confirmations(user, 'mcp').decide({ path, revision, digest }, action, inventory);
      recheck();
      return scan(user);
    } finally {
      if (inFlight.get(path) === controller) {
        inFlight.delete(path);
        changed();
      }
    }
  }
  async function invoke(user: string, card: ServerCard, action: UpstreamAction, signal: AbortSignal, active: () => void) {
    const check = () => {
      active();
      if (owner() !== user || signal.aborted || db.runs.mode !== 'replay') throw new Error('Session expired');
      const now = scan(user).items.find(entry => entry.path === card.path);
      if (!now || now.status !== 'approved' || card.digest !== now.digest || now.revision !== card.revision ||
          !now.tools.includes(action.name) || JSON.stringify(now.server) !== JSON.stringify(card.server))
        throw new Error('Confirmation expired');
    };
    if (!connector?.invoke) throw new Error('Gateway unavailable');
    check();
    const controller = new AbortController();
    calls.set(controller, check);
    try { return await connector.invoke(card, action, AbortSignal.any([controller.signal, signal]), check); }
    finally { calls.delete(controller); }
  }
  const handlers: Handlers = {
    'mcp.list': ({ generation }) => scan(current(generation)),
    'mcp.review': decide,
  };
  function cancel() {
    for (const item of inFlight.values()) item.abort();
    inFlight.clear();
    for (const controller of calls.keys()) controller.abort();
  }
  function refresh() {
    recheck();
    for (const controller of inFlight.values()) controller.abort();
    inFlight.clear();
    const user = owner();
    if (user && db.runs.mode === 'replay') scan(user);
    changed();
  }
  return { handlers, refresh, scan, invoke, cancel, close: cancel };
}
export type ServerTrust = ReturnType<typeof serverTrust>;
