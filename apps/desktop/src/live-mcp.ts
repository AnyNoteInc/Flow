import { basename } from 'node:path';
import { headerSecret, pinnedDirectory, readServerSources, sourceDigest, type ServerSource } from '@flow/config';
import type { Storage } from '@flow/db';
import type { Redactor } from '@flow/logging';
import { ExternalReadError, ToolRefusal, type ExternalOperation } from '@flow/mcp';
import {
  mailSource, serverDirectory, toolAlias, type ServerAuthentication, type ServerCard, type ServerDecision, type ToolRole, type ToolSubject,
} from '@flow/shared';
import { authorizedStep } from './agent-scope';
import { context7Access, context7Login, context7Resource } from './context7-oauth';
import type { Handlers } from './gateway';
import { mcpHeader, withCredentialDeadline } from './mcp-headers';
import { mcpHttps, type McpCredential } from './mcp-https';
import { liveInventory, readArguments, readManifest, readResult } from './mcp-reads';
import { localMcp } from './mcp-stdio';
import type { Vault } from './secrets';

type Action = { name: string; arguments: Record<string, unknown> };
type Peer = {
  digest: string;
  request(action: Action | undefined, signal: AbortSignal, check: () => void, importKey?: boolean): Promise<unknown>;
};
type Settings = {
  home: string; db: Storage; redactor: Redactor; vault: Vault;
  owner(generation?: number): string | undefined;
  open?(url: string): Promise<void>;
  online(): boolean;
  changed(): void;
};
const denied = () => new ToolRefusal('denied');
const roles: ToolRole[] = ['chat', 'analyst', 'developer', 'reviewer'];
const inventoryDigest = (tools: ReturnType<typeof liveInventory>) =>
  sourceDigest(JSON.stringify([...tools].sort(([a],[b]) => a.localeCompare(b, 'en'))));
const alias = (name: string) => name.toLowerCase().replaceAll('_', '-');

type ResolveBearer = (user: string, signal: AbortSignal, check: () => void) => Promise<string>;
function peer(source: ServerSource, vault: Vault, user: string, resolveBearer: ResolveBearer): Peer | undefined {
  const { name, path, value } = source;
  if (!readManifest(name) || path !== 'mcp/' + name + '.toml' || value.enabled === false || value.flow?.desktop_only) return;
  if ('command' in value) return localMcp(source);
  const { url, flow } = value;
  if (/[?#\\\s]/.test(url)) return;
  if (name === 'context7') {
    if (![context7Resource, 'https://mcp.context7.com/mcp'].includes(url) || flow?.header || flow?.token) return;
  } else if (['grafana', 'obsidian', 'okno'].includes(name) || !flow?.header || !flow.header_scheme ||
      new URL(url).hostname === 'mcp.context7.com' || flow.token !== headerSecret(name, url, flow.header_scheme)) return;
  // connect() constructs a fresh peer per operation. Resolve the OS credential
  // once for its inventory and call, never across turns, owners or operations.
  let header: McpCredential | undefined;
  return { digest: source.fingerprint, async request(action, signal, check, importKey) {
    if (url === context7Resource && header === undefined) header = { context7: await resolveBearer(user, signal, check) };
    if (flow?.header && header === undefined) header = await mcpHeader(source, user, vault, !!importKey, check, signal);
    check();
    return mcpHttps(url, header, action, signal, check);
  } };
}

export function liveMcp(options: Settings) {
  const { home, db, redactor, owner, vault, online } = options;
  const root = pinnedDirectory(home);
  const active = new Map<string, AbortController>();
  const store = (user: string) => db.confirmations(user, 'mcp', 'read-only');
  // Only one Context7 endpoint is supported. Serialize refresh, replacement
  // and removal so a rotated token can never resurrect a signed-out session.
  let updating = Promise.resolve();
  function exclusive<T>(run: () => Promise<T>) {
    const pending = updating.then(run);
    updating = pending.then(() => {}, () => {});
    return pending;
  }
  const slot = (user: string) => 'live-mcp.' + sourceDigest(JSON.stringify([user, context7Resource]));
  const resolveBearer: ResolveBearer = (user, signal, check) =>
    withCredentialDeadline(signal, stop => exclusive(async () => {
      // Include time queued behind a native write. Never start a stale refresh.
      const current = () => { stop.throwIfAborted(); check(); };
      current();
      const key = slot(user);
      const saved = await vault.resolve('${secret:' + key + '}', new Set([key]), stop);
      current();
      if (typeof saved !== 'string') throw denied();
      // A refresh may consume the saved token. Once it starts, finish it and keep
      // the replacement even if the reader is gone. Sign-out waits in this queue.
      const { bearer, updated } = await context7Access(saved, AbortSignal.timeout(20_000)).catch(() => {
        current();
        throw new ExternalReadError('authorization');
      });
      if (updated) await vault.put(key, updated);
      current();
      redactor.protect(bearer);
      return bearer;
    }));
  function session(generation?: number) {
    const user = owner(generation);
    if (!user || db.runs.mode !== 'live') throw denied();
    return user;
  }
  function sources(user: string) {
    const { entries, errors } = readServerSources(home, redactor.containsSecret, { kind: 'user' }, root);
    const imports = entries.flatMap(source => {
      const { name, path, value } = source;
      if (entries.some(other => other !== source && alias(other.name) === alias(name))) return [];
      const target = 'url' in value ? new URL(value.url).origin : name === 'grafana' && value.env?.GRAFANA_URL && URL.canParse(value.env.GRAFANA_URL) ?
        new URL(value.env.GRAFANA_URL).origin : basename(value.command);
      if (redactor.containsSecret(target)) return [];
      const transport = peer(source, vault, user, resolveBearer);
      if (!transport) return [];
      const digest = sourceDigest(JSON.stringify(['reads-v1', transport.digest, readManifest(name)]));
      return [{ source, path, digest, target, transport }];
    });
    return { imports, errors };
  }
  function scan(user: string) {
    if (session() !== user) throw denied();
    const { imports, errors } = sources(user);
    const trust = store(user);
    trust.observe(imports);
    const items = imports.map<ServerCard>(({ path, target, source: { value, name } }) => {
      const entry = trust.read(path)!;
      const { flow } = value;
      const tools = entry.inventory ?? [];
      const status = !online() ? 'offline' : entry.approved ? 'approved' : entry.revoked ? 'revoked' :
        tools.length ? 'pending' : 'unknown';
      return { ...entry.ref, tools, status,
        ...('url' in value && value.url === context7Resource && { oauth: 'context7' as const }), server: {
        origin: { kind: 'user' }, name: alias(name), target, transport: 'url' in value ? 'https' : 'stdio',
        args: [], environment: [], scripts: [], requested: null, disabled: [], ask: [],
        roles: roles.filter(role => !flow?.agents || flow.agents.includes(role)),
        projects: flow?.projects ?? [], workflows: flow?.workflows ?? [],
      } };
    });
    return serverDirectory.parse({ items, errors });
  }
  // The checked path, revision, owner and inventory travel together. No
  // command, arbitrary URL, role or server name can be supplied by a model.
  function lookup(user: string, ref: Pick<ServerCard, 'path' | 'digest' | 'revision'>) {
    if (session() !== user || !online()) throw denied();
    const item = scan(user).items.find(row => row.path === ref.path);
    if (!item || item.digest !== ref.digest || item.revision !== ref.revision) throw denied();
    return item;
  }
  function connect(user: string, card: ServerCard) {
    const { imports } = sources(user);
    const found = imports.find(entry => entry.path === card.path);
    if (!found) throw denied();
    store(user).observe(imports);
    const current = store(user).read(card.path);
    if (!current?.active || current.ref.digest !== card.digest || current.ref.revision !== card.revision) throw denied();
    return found;
  }
  async function authenticate(input: ServerAuthentication) {
    const user = session(input.generation);
    const { path } = input;
    const open = options.open;
    if (!open || active.has(path) || lookup(user, input).oauth !== 'context7') throw denied();
    const controller = new AbortController();
    active.set(path, controller);
    const trust = store(user);
    let ref = trust.read(path)!.ref;
    function check() {
      if (controller.signal.aborted || session(input.generation) !== user || lookup(user, ref).oauth !== 'context7') throw denied();
    }
    try {
      const record = input.action === 'signIn' ? await context7Login(url => {
        check();
        return open(url);
      }, controller.signal) : undefined;
      await exclusive(async () => {
        check();
        // Invalidate even an existing chat before changing the identity it uses.
        trust.decide(ref, 'inspect');
        ref = trust.read(path)!.ref;
        options.changed();
        check();
        if (record) await vault.put(slot(user), record);
        else await vault.remove(slot(user));
        check();
      });
      return scan(user);
    } finally { active.delete(path); options.changed(); }
  }
  async function review(input: ServerDecision) {
    const user = session(input.generation);
    const { path, action } = input;
    const card = lookup(user, input);
    if (action === 'revoke' && card.status === 'approved' && active.has(path)) {
      active.get(path)!.abort();
      const trust = store(user);
      trust.decide(trust.read(path)!.ref, 'revoke');
      options.changed();
      return scan(user);
    }
    if (active.has(path)) throw denied();
    const trust = store(user);
    const controller = new AbortController();
    active.set(path, controller);
    const ref = trust.read(path)!.ref;
    try {
      if (action === 'discover') {
        if (card.status !== 'unknown' && card.status !== 'revoked') throw denied();
        trust.decide(ref, 'inspect');
        const ticket = trust.read(path)!.ref;
        const check = () => {
          if (controller.signal.aborted || session(input.generation) !== user) throw denied();
          lookup(user, ticket);
        };
        const { source, transport } = connect(user, { ...card, ...ticket });
        const tools = liveInventory(source, await transport.request(undefined, controller.signal, check, true));
        check();
        if (!tools.size) throw denied();
        trust.decide(ticket, 'discover', [...tools.keys()].sort(), inventoryDigest(tools));
      } else {
        if (action === 'approve' ? card.status !== 'pending' || !card.tools.length || !card.server.roles.length :
            card.status !== 'approved') throw denied();
        trust.decide(ref, action);
      }
      return scan(user);
    } finally { active.delete(path); options.changed(); }
  }

  function matches(value: unknown, type: unknown) {
    switch (type) {
      case 'array': return Array.isArray(value);
      case 'integer': return Number.isSafeInteger(value);
      case 'object': return !!value && typeof value === 'object' && !Array.isArray(value);
      case 'any': return true;
      default: return typeof value === type;
    }
  }

  function operations(subject: ToolSubject): ExternalOperation[] {
    const user = subject.account;
    if (!user || !online() || session() !== user || subject.profileSlot || subject.role === 'assistant' ||
        (subject.role === 'chat' ? subject.area !== 'mcp' : !subject.runId || subject.area)) return [];
    const process = () => subject.role === 'chat' ? undefined : authorizedStep(home, db, subject).graph;
    const graph = process();
    // A process that reads letters has no servers (S8-11).
    if (graph && mailSource(graph)) return [];
    const id = graph?.project;
    return scan(user).items.flatMap(card => {
      const { server, path } = card;
      if (card.status !== 'approved' || !server.roles.includes(subject.role) ||
          server.projects.length && (!id || !server.projects.includes(id)) ||
          server.workflows.length && (!subject.workflowId || !server.workflows.includes(subject.workflowId))) return [];
      const domain = server.transport === 'https' || server.name === 'grafana' ? server.target : 'stdio/' + server.target;
      const permitted = (tool: string) => {
        const rule = db.toolActions.policy(user, toolAlias(server.name, tool), subject.role, path);
        return (rule ?? 'allow') === 'allow' && (db.toolActions.policy(user, domain) ?? 'allow') === 'allow';
      };
      return ['list_tools', ...card.tools].map<ExternalOperation>(tool => {
        const listing = tool === 'list_tools';
        const name = toolAlias(server.name, tool);
        return {
          description: { name, description: listing ?
            'Прочитать список разрешённых инструментов и названия параметров сервера ' + server.name + '.' :
            'Только чтение. Параметры операции ' + tool + ' узнай через ' + toolAlias(server.name, 'list_tools') + '.',
            inputSchema: { type: 'object', properties: {}, additionalProperties: !listing } },
          policy() {
            const row = store(user).read(path);
            return online() && user === owner() && row?.approved && row.ref.digest === card.digest &&
              row.ref.revision === card.revision && permitted(tool) ? 'allow' : 'deny';
          },
          parse(args) {
            if (listing && Object.keys(args).length) throw denied();
            return readArguments(args);
          },
          async run(args, ctx) {
            const check = () => {
              ctx.check();
              if (process()?.project !== id || lookup(user, card).status !== 'approved') throw denied();
            };
            check();
            const { source, transport } = connect(user, card);
            const now = liveInventory(source, await transport.request(undefined, ctx.signal, check));
            check();
            if (inventoryDigest(now) !== store(user).read(path)?.saved) throw denied();
            if (listing) {
              const tools = card.tools.flatMap(key => {
                const spec = now.get(key);
                return spec && permitted(key) ? [{ name: toolAlias(server.name, key), parameters: spec.parameters, required: spec.required }] : [];
              });
              if (!tools.length) throw denied();
              return { tools };
            }
            const spec = now.get(tool);
            if (!spec || Object.keys(args).some(key => !Object.hasOwn(spec.parameters, key) || !matches(args[key], spec.parameters[key])) ||
                spec.required.some(key => !Object.hasOwn(args, key))) throw denied();
            const result = await transport.request({ name: spec.name, arguments: args }, ctx.signal, check);
            check();
            return readResult(result, redactor.containsSecret);
          },
        };
      });
    });
  }
  function cancel() {
    for (const controller of active.values()) controller.abort();
  }
  const handlers: Handlers = {
    'mcp.list': ({ generation }) => scan(session(generation)),
    'mcp.review': review,
    'mcp.authenticate': authenticate,
  };
  // A refresh reaches the vault only after the provider answers. Wait for it on exit.
  return { scan, operations, handlers, cancel, drain: () => updating, refresh() { cancel(); options.changed(); } };
}
