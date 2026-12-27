import { isDeepStrictEqual } from 'node:util';
import {
  canonical, commandLine, findProgram, givenValues, headerSecret, launchFolder, parseServers, pinnedDirectory, readServerSources, serverDigest, serverFiles, serverTarget,
  maxServerFiles, serverVariables, sourceDigest, type ServerSource,
} from '@flow/config';
import type { Storage } from '@flow/db';
import type { Redactor } from '@flow/logging';
import { ExternalReadError, ToolRefusal, type UpstreamClient } from '@flow/mcp';
import {
  addressProblem, addressShown, serverCard, serverDirectory, serverDraft, serverKeys, serverOutcome, type ExternalReadFailure, type RemoteServer,
  type ServerAction, type ServerActions, type ServerAuthentication, type ServerCard, type ServerDirectory, type ServerDraft, type ServerInspection, type ServerKeyInput,
  type ServerOutcome, type ServerReason, type ServerSave, type ServerText, type SourceIssue, type ToolRole, type UpstreamAnswer,
} from '@flow/shared';
import type { Handlers } from './gateway';
import { readResult } from './mcp-reads';
import { oneWindow, pageMark, questionPages } from './question-pages';
import { SecretError, type Vault } from './secrets';
import { describeTools, plainAlias, plainText, serverAlias, type StoredTool } from './server-tools';
import type { TeamPackages } from './team-packages';

export interface ServerQuestion { message: string; detail: string; button: string }
export interface ServersOptions {
  db: Storage; redactor: Redactor; vault: Vault;
  /** FLOW_HOME, and the folder and variables of the person that programs get. */
  home: string; person: { home: string; env: Record<string, string | undefined> };
  owner(generation?: number): string | undefined;
  /** Absent when the gateway did not start. */
  upstream?: Pick<UpstreamClient, 'request' | 'release'>;
  online(): boolean;
  /** A window of the system, not of the interface: the interface alone can never start a program (S8-06). */
  confirm(question: ServerQuestion): Promise<boolean>;
  open(url: string): Promise<void>;
  changed(): void;
  teams?: Pick<TeamPackages, 'servers'>;
}
type Entry = {
  source: ServerSource; digest: string; card: ServerCard; tools: StoredTool[];
  /** The program found for the command now. */
  program?: string;
  /** Processes may know another server under this name. */
  replaced: boolean;
};
type Failure = { digest: string; reason: ServerReason; detail?: string };
class Refused extends Error {
  constructor(readonly reason: ServerReason, readonly detail?: string) { super(reason); }
}

const roles: ToolRole[] = ['chat', 'analyst', 'developer', 'reviewer'];
const hidden = 'В параметрах сервера есть сохранённый ключ. Замените его ссылкой ${secret:имя}.';
const waitsForKey = new Set<ServerReason>(['key', 'keyFormat', 'rejected']);
const readFailures: Partial<Record<ServerReason, ExternalReadFailure>> = {
  key: 'authorization', keyFormat: 'authorization', rejected: 'authorization', signIn: 'authorization', vault: 'credentialStore', timeout: 'timeout', tooLarge: 'tooLarge',
};
/** A server that is on, whatever its last answer was: the next call tries again and says what is wrong. */
export const serverActive = (card: ServerCard) => ['on', 'key', 'signIn', 'failed'].includes(card.status);
/** What the file itself says to the server: it is shown to the person, so it may hold no key. */
const literals = (value: ServerSource['value']) => Object.values(('url' in value ? value.http_headers : value.env) ?? {}).filter(text => !text.includes('${secret:'));
const cut = (value: number, low: number, high: number) => Math.round(Math.min(high, Math.max(low, value)));

/** The MCP servers of the person: their files, the agreement to each of them, its keys, its connection and its tools (S8-06). */
export function mcpServers(options: ServersOptions) {
  const { home, person, db, redactor, vault, owner, upstream } = options;
  const root = pinnedDirectory(home);
  const files = serverFiles(home);
  const busy = new Set<string>();
  const running = new Map<string, Set<AbortController>>();
  const failures = new Map<string, Failure>();
  /** A new key, sign-in or start means a new connection. */
  const epochs = new Map<string, number>();
  const connections = new Map<string, { user: string; path: string; digest: string; slot: string }>();
  let cached: { user: string; at: number; entries: Entry[]; errors: SourceIssue[] } | undefined;
  const sensitive = redactor.containsSecret;

  // Keys. A key belongs to one account, one file and one address, or one command with all that decides what it runs as: its
  // folder and variables. Whatever of it changes, the key is asked for again.
  const destination = ({ value }: ServerSource) => 'url' in value ? new URL(value.url).origin :
    JSON.stringify([commandLine(value), value.cwd ?? '', canonical(value.env ?? {}), canonical(value.env_vars ?? [])]);
  const slotOf = (...parts: string[]) => sourceDigest(JSON.stringify(parts));
  function keySlot(user: string, source: ServerSource, label: string) {
    const { name, value } = source;
    const flow = 'url' in value ? value.flow : undefined;
    // Saved by an earlier version for the company's proxy.
    if ('url' in value && flow?.header_scheme && flow.token === '${secret:' + label + '}' && flow.token === headerSecret(name, value.url, flow.header_scheme))
      return { slot: slotOf(user, flow.token), assumed: true };
    return { slot: slotOf('key-1', user, source.path, destination(source), label), assumed: false };
  }
  const sessionSlot = (user: string, { path, value }: ServerSource) => slotOf('session-1', user, path, 'url' in value ? value.url : '');
  const vaultName = (slot: string) => 'live-mcp.' + slot;
  async function secret(slot: string, signal: AbortSignal) {
    const name = vaultName(slot);
    // The system may ask the person for the keychain and wait forever.
    const wait = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
    try {
      return await new Promise<unknown>((resolve, reject) => {
        wait.addEventListener('abort', () => { reject(signal.aborted ? new ToolRefusal('cancelled') : new Refused('vault')); }, { once: true });
        vault.resolve('${secret:' + name + '}', new Set([name]), wait).then(resolve, reject);
      }) as string;
    } catch (error) {
      if (error instanceof SecretError && error.message === 'missing') return;
      throw error instanceof ToolRefusal ? error : new Refused('vault');
    }
  }
  const save = (slot: string, value: string) => vault.put(vaultName(slot), value).catch(() => { throw new Refused('vault'); });
  /** A sign-in is one text in the keychain, but its tokens turn up one by one. */
  function hideSession(text: string) {
    try {
      const { tokens, client } = JSON.parse(text) as { tokens?: Record<string, unknown>; client?: Record<string, unknown> };
      for (const value of [tokens?.access_token, tokens?.refresh_token, tokens?.id_token, client?.client_secret]) if (typeof value === 'string') redactor.protect(value);
    } catch { /* Not a sign-in: the gateway refuses it. */ }
    return text;
  }
  const erase = (slots: string[]) => Promise.all(slots.map(slot => vault.remove(vaultName(slot)).catch(() => false)));

  // Files.
  function sources(user: string) {
    const { entries, errors } = readServerSources(home, sensitive, { kind: 'user' }, root);
    if (!options.teams) return { entries, errors };
    const library = options.teams.servers(user);
    const names = new Set(entries.map(item => item.name));
    // A server of a project comes before the person's own, and both before the one of a package.
    const all = [...library.entries.filter(item => item.origin.kind === 'repo'), ...entries,
      ...library.entries.filter(item => item.origin.kind === 'team' && !names.has(item.name))];
    return { entries: all, errors: [...errors, ...library.errors] };
  }
  function describe(user: string, source: ServerSource, digest: string, name: string) {
    const { path, name: title, origin, value } = source;
    const store = db.servers(user);
    const row = store.read(path)!;
    const { memory } = row;
    const { flow } = value;
    const keys = serverKeys(value).map(label => {
      const { slot, assumed } = keySlot(user, source, label);
      return { label, saved: memory.keys[slot] ?? assumed };
    });
    const failed = failures.get(path);
    const failure = !options.online() ? { reason: 'gateway' as const, detail: undefined } : failed?.digest === digest ? failed : undefined;
    const program = 'url' in value ? undefined : findProgram(value.command, person.env.PATH ?? '', launchFolder(value, person.home));
    // The word was given for the program that was shown. When another one is found now, it has to be given again.
    const agreed = row.confirmed && (!program || memory.program === program);
    const wrong = failure && { reason: failure.reason, ...(failure.detail && { detail: failure.detail }) };
    const state: Pick<ServerCard, 'status' | 'reason' | 'detail'> =
      flow?.desktop_only ? { status: 'off', reason: 'desktop' } :
      !agreed ? { status: row.changed || row.confirmed ? 'changed' : value.enabled === false ? 'off' : 'new', ...wrong } :
      row.off || value.enabled === false ? { status: 'off', ...wrong } :
      keys.some(key => !key.saved) ? { status: 'key', reason: 'key' } :
      wrong ? { status: waitsForKey.has(wrong.reason) ? 'key' : wrong.reason === 'signIn' ? 'signIn' : 'failed', ...wrong } : { status: 'on' };
    const card = serverCard.parse({
      path, revision: row.revision, digest, name, title, origin, ...state, agreed, keys, signedIn: memory.signedIn,
      ...('url' in value ? { transport: 'http', target: value.url } : { transport: 'stdio', target: commandLine(value), folder: launchFolder(value, person.home) }),
      variables: serverVariables(value), removed: memory.removed, ...(memory.checkedAt && { checkedAt: memory.checkedAt }),
      tools: memory.tools.map(({ about, name, wire, title, access, unusable }) =>
        ({ name, wire, ...(title && { title }), access, ...(unusable && { unusable }), description: plainText(about, 500) })),
      roles: [...new Set(flow?.agents ?? roles)], projects: origin.kind === 'repo' ? [origin.key] : flow?.projects ?? [], workflows: flow?.workflows ?? [],
    });
    return { source, digest, card, tools: memory.tools, program, replaced: memory.replaced || (row.confirmed && !agreed) };
  }
  function read(user: string, fresh = false) {
    if (!fresh && cached?.user === user && Date.now() - cached.at < 300 && Date.now() >= cached.at) return cached;
    const { entries: all, errors } = sources(user);
    for (const { path } of all.slice(maxServerFiles)) errors.push({ path, line: 1, retained: false, message: 'В «Потоке» доступно до ' + maxServerFiles + ' серверов.' });
    const kept = all.slice(0, maxServerFiles).map(source => ({ source, digest: serverDigest(source) }));
    db.servers(user).observe(kept.map(({ source, digest }) => ({ path: source.path, digest })));
    const entries = kept.flatMap<Entry>(({ source, digest }) => {
      const { origin, path } = source;
      const layer = origin.kind === 'repo' ? 'repo/' + origin.key : '';
      try {
        const name = db.servers(user).alias(path, { layer, title: source.name }, taken => serverAlias(source.name, taken, path));
        const entry = describe(user, source, digest, name);
        const { target, title, folder = '', variables, projects, workflows } = entry.card;
        if ([target, title, folder, ...variables, ...projects, ...workflows, ...literals(source.value)].some(sensitive)) throw new Refused('file');
        return [entry];
      } catch (error) {
        errors.push({ path, line: 1, retained: false, message: error instanceof Refused ? hidden : 'Проверьте имя сервера, роли, проекты и процессы в его файле.' });
        return [];
      }
    });
    cached = { user, at: Date.now(), entries, errors };
    return cached;
  }
  function scan(user: string): ServerDirectory {
    const { entries, errors } = read(user);
    return serverDirectory.parse({ items: entries.map(item => item.card), errors: errors.slice(0, 128) });
  }
  const find = (user: string, path: string, fresh = true) => read(user, fresh).entries.find(item => item.source.path === path);
  /** What was learned about a server, not decided by the person. */
  function facts(user: string, path: string, digest: string, update: Parameters<ReturnType<Storage['servers']>['remember']>[2]) {
    db.servers(user).remember(path, digest, update);
    cached = undefined;
  }
  function news() {
    cached = undefined;
    options.changed();
  }

  // Connections.
  function connectionId(user: string, { source: { path }, digest, source }: Entry) {
    const id = sourceDigest(JSON.stringify(['connection', user, path, digest, epochs.get(path) ?? 0]));
    connections.set(id, { user, path, digest, slot: sessionSlot(user, source) });
    return id;
  }
  function disconnect(path: string) {
    epochs.set(path, (epochs.get(path) ?? 0) + 1);
    for (const [id, item] of connections) if (item.path === path) { connections.delete(id); upstream?.release(id); }
  }
  function stop(path: string) {
    for (const controller of running.get(path) ?? []) controller.abort();
    disconnect(path);
  }
  async function guarded<T>(path: string, signal: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>) {
    const controller = new AbortController();
    const all = running.get(path) ?? new Set();
    running.set(path, all.add(controller));
    try { return await run(signal ? AbortSignal.any([signal, controller.signal]) : controller.signal); } finally {
      all.delete(controller);
      if (!all.size) running.delete(path);
    }
  }
  function note(path: string, digest: string, reason?: ServerReason, detail?: string) {
    const before = failures.get(path);
    const words = detail && !sensitive(detail) ? plainText(detail, 300) : '';
    if (reason) failures.set(path, { digest, reason, ...(words && { detail: words }) });
    else failures.delete(path);
    if (!isDeepStrictEqual(before, failures.get(path))) news();
  }
  function remember(user: string, { source, digest }: Entry, raw: readonly unknown[]) {
    const { value, path, name } = source;
    facts(user, path, digest, memory => {
      const tools = describeTools(raw, { title: name, enabled: value.enabled_tools, disabled: value.disabled_tools, ask: value.flow?.ask, known: memory.tools, sensitive });
      const now = new Set(tools.map(tool => tool.wire));
      return { tools, checkedAt: new Date().toISOString(), removed: [...new Set([...memory.removed, ...memory.tools.map(tool => tool.wire)])].filter(wire => !now.has(wire)).slice(0, 512) };
    });
  }
  /** Connects with the keys of the person and reads the tools. */
  async function connect(user: string, entry: Entry, signal: AbortSignal) {
    const { source, digest } = entry;
    const { value, path } = source;
    if (!upstream || !options.online()) throw new Refused('gateway');
    const found = new Map<string, string>();
    const lost: string[] = [];
    for (const label of serverKeys(value)) {
      const { slot } = keySlot(user, source, label);
      const clear = await secret(slot, signal);
      if (clear === undefined) lost.push(slot);
      else found.set(label, clear);
    }
    const slot = sessionSlot(user, source);
    const signedIn = entry.card.signedIn;
    const session = signedIn ? await secret(slot, signal) : undefined;
    if (session !== undefined) hideSession(session);
    if (lost.length || (signedIn && session === undefined)) {
      facts(user, path, digest, memory => ({ keys: { ...memory.keys, ...Object.fromEntries(lost.map(item => [item, false])) }, signedIn: session !== undefined }));
      throw new Refused(lost.length ? 'key' : 'signIn');
    }
    const target = serverTarget(value, found, person, session);
    if (target.transport === 'stdio') {
      const program = findProgram(target.command, person.env.PATH ?? '', target.cwd);
      if (!program) throw new Refused('program');
      if (program !== db.servers(user).read(path)?.memory.program) throw new Refused('stale');
      target.command = program;
    }
    signal.throwIfAborted();
    const start = value.startup_timeout_sec ?? (value.startup_timeout_ms ?? 0) / 1000;
    // The first start of `npx` or `uvx` downloads the server.
    const timeout = cut(1000 * (start || (target.transport === 'stdio' ? 60 : 30)), 1000, 600_000);
    const answer = await upstream.request({ kind: 'open', connection: connectionId(user, entry), target, timeout }, { signal });
    if (answer.type === 'failed') throw new Refused(answer.reason, answer.detail);
    if (answer.type !== 'tools') throw new Refused('protocol');
    remember(user, entry, answer.tools);
    if (!db.servers(user).read(path)?.memory.tools.length) throw new Refused('noTools');
  }

  // What the person does. Every action ends with a reason and the list as it is after it.
  async function act(generation: number, path: string | undefined, run: (user: string) => Promise<string[] | void>): Promise<ServerOutcome> {
    const user = owner(generation);
    const after = () => { cached = undefined; return user ? scan(user) : { items: [], errors: [] }; };
    const refused = (error: unknown): ServerOutcome => {
      const reason = error instanceof Refused ? error.reason : error instanceof ToolRefusal ? 'stale' : 'file';
      const detail = error instanceof Refused && error.detail && !sensitive(error.detail) ? plainText(error.detail, 300) : '';
      return serverOutcome.parse({ ok: false, reason, ...(detail && { detail }), directory: after() });
    };
    if (!user) return refused(new Refused('account'));
    if (path !== undefined && busy.has(path)) return refused(new Refused('busy'));
    if (path !== undefined) busy.add(path);
    try {
      const paths = await run(user);
      if (owner(generation) !== user) return refused(new Refused('account'));
      return serverOutcome.parse({ ok: true, directory: after(), ...(paths && { paths }) });
    } catch (error) { return refused(error); } finally {
      if (path !== undefined) busy.delete(path);
      news();
    }
  }
  function exactly(user: string, ref: Pick<ServerAction, 'path' | 'revision' | 'digest'>) {
    const entry = find(user, ref.path);
    if (!entry || entry.digest !== ref.digest || entry.card.revision !== ref.revision) throw new Refused('stale');
    return entry;
  }
  const refOf = ({ card: { path, digest, revision } }: Entry) => ({ path, digest, revision });
  /** Everything the person agrees to: the exact address with its headers, or the whole command with the program, the folder and the variables of its file. */
  function terms({ source: { value }, card, program, replaced }: Entry) {
    const given = givenValues(value).join('\n');
    const before = replaced ? ['Процессы с сервером «' + card.name + '» после этого будут работать с тем, что показано здесь.'] : [];
    if ('url' in value) return ['Адрес: ' + addressShown(value.url), ...(given ? ['Заголовки:\n' + given] : []), ...before];
    if (!program) throw new Refused('program');
    return ['Команда:\n' + card.target, 'Программа: ' + program, 'Папка: ' + launchFolder(value, person.home), given ? 'Переменные:\n' + given : 'Переменные: нет', ...before];
  }
  function question(entry: Entry): ServerQuestion {
    const { source: { value }, card } = entry;
    return 'url' in value ? { message: 'Подключить сервер «' + card.title + '»?', button: 'Подключить',
      detail: [...terms(entry), 'Чат сможет отправлять серверу запросы и читать его ответы. Подключайте только серверы, которым доверяете.'].join('\n\n') } :
      { message: 'Запускать программу «' + card.title + '»?', button: 'Запускать',
        detail: [...terms(entry), 'Она будет работать на этом компьютере с вашими правами. Запускайте только программы, которым доверяете.'].join('\n\n') };
  }
  const asked = (user: string, { source }: Entry) => find(user, source.path)?.card.agreed !== true;
  /** A long question takes several windows, and a refusal in any of them is a refusal of all. */
  async function confirmed({ detail, ...rest }: ServerQuestion) {
    const pages = questionPages(detail);
    for (const [index, page] of pages.entries())
      if (!await options.confirm({ ...rest, button: index + 1 < pages.length ? 'Дальше' : rest.button, detail: [pageMark(index, pages.length), page].filter(Boolean).join('\n\n') })) return false;
    return true;
  }
  /** What is there now must be what the person has just seen. */
  function unchanged(user: string, before: Entry) {
    const now = find(user, before.source.path);
    if (now?.digest !== before.digest || !isDeepStrictEqual(terms(now), terms(before))) throw new Refused('stale');
  }
  /** The person's word for exactly this declaration, asked once in a window of the system. */
  async function agree(user: string, before: Entry, generation: number) {
    if (before.source.value.flow?.desktop_only) throw new Refused('desktop');
    if (asked(user, before)) {
      if (!await confirmed(question(before))) throw new Refused('declined');
      if (owner(generation) !== user) throw new Refused('account');
      unchanged(user, before);
    }
    switchOn(user, before);
  }
  function switchOn(user: string, { source, digest, program }: Entry) {
    if (source.value.enabled === false) {
      if (source.origin.kind !== 'user') throw new Refused('file');
      files.enable(source);
    }
    const now = find(user, source.path);
    if (now?.digest !== digest) throw new Refused('stale');
    if (['new', 'changed', 'off'].includes(now.card.status)) db.servers(user).confirm(refOf(now), program);
  }
  /** Opens a server that is on. The reason of a failure stays on its card. */
  async function start(user: string, path: string) {
    const entry = find(user, path);
    if (!entry) throw new Refused('stale');
    try {
      await guarded(path, undefined, signal => connect(user, entry, signal));
      note(path, entry.digest);
    } catch (error) {
      // Switched off or changed meanwhile: that is what the person wanted.
      const now = find(user, path);
      if (!(error instanceof Refused) || now?.digest !== entry.digest || !serverActive(now.card)) throw new Refused('stale');
      note(path, entry.digest, error.reason, error.detail);
      throw error;
    }
  }
  const missing = (entry: Entry) => entry.card.keys.some(key => !key.saved);

  const turnOn = (input: ServerAction) => act(input.generation, input.path, async user => {
    const entry = exactly(user, input);
    if (entry.source.value.flow?.desktop_only) throw new Refused('desktop');
    if (missing(entry)) throw new Refused('key');
    if (!options.online()) throw new Refused('gateway');
    await agree(user, entry, input.generation);
    disconnect(input.path);
    facts(user, input.path, entry.digest, () => ({ removed: [] }));
    await start(user, input.path);
  });
  const warning = 'Программы будут работать на этом компьютере с вашими правами, а чат сможет отправлять серверам запросы. Включайте только то, чему доверяете.';
  /**
   * Many servers with one press. The window of the system still shows every command and address in full: a few servers at a time,
   * because a longer window would not fit the screen and its end would be agreed to unseen.
   */
  const turnOnAll = ({ generation, servers }: ServerActions) => act(generation, undefined, async user => {
    // One whose command changed since the person agreed must not hide among the others: it has a window of its own.
    const entries = servers.map(ref => exactly(user, ref)).filter(({ source, card }) => !source.value.flow?.desktop_only && card.status !== 'changed');
    if (!options.online()) throw new Refused('gateway');
    if (entries.some(entry => busy.has(entry.source.path))) throw new Refused('busy');
    const paths = entries.map(entry => entry.source.path);
    for (const path of paths) busy.add(path);
    try {
      const pages: { entry: Entry; text: string }[][] = [];
      const ready = entries.filter(entry => !asked(user, entry));
      for (const entry of entries) {
        if (!asked(user, entry)) continue;
        let text: string;
        try { text = [entry.card.title, ...terms(entry)].join('\n'); } catch (error) { failed(user, entry, error); continue; }
        // One that does not fit has windows of its own.
        const page = pages.at(-1);
        if (page && page.length < 5 && oneWindow([warning, ...page.map(item => item.text), text].join('\n\n'))) page.push({ entry, text });
        else pages.push([{ entry, text }]);
      }
      let agreed = !pages.length;
      for (const [index, page] of pages.entries()) {
        const many = pages.length > 1 ? ' Часть ' + (index + 1) + ' из ' + pages.length + '.' : '';
        if (!await confirmed({ message: page.length > 1 ? 'Включить серверы (' + page.length + ')?' : 'Включить сервер «' + page[0]!.entry.card.title + '»?',
          button: page.length > 1 ? 'Включить все' : 'Включить',
          detail: [warning + many,
            ...page.map(item => item.text)].join('\n\n') })) break;
        if (owner(generation) !== user) throw new Refused('account');
        agreed = true;
        for (const { entry } of page) try { unchanged(user, entry); ready.push(entry); } catch (error) { failed(user, entry, error); }
      }
      if (!agreed) throw new Refused('declined');
      const waiting = ready.filter(entry => {
        try { switchOn(user, entry); } catch (error) { failed(user, entry, error); return false; }
        disconnect(entry.source.path);
        facts(user, entry.source.path, entry.digest, () => ({ removed: [] }));
        return !missing(entry);
      }).map(entry => entry.source.path);
      news();
      // Each reason stays on its card. The first start of `npx` downloads the server: not all of them at once.
      await Promise.all(Array.from({ length: 4 }, async () => {
        for (let path = waiting.shift(); path; path = waiting.shift()) await start(user, path).catch(() => { /* On the card. */ });
      }));
    } finally { for (const path of paths) busy.delete(path); }
  });
  function failed(user: string, { source: { path }, digest }: Entry, error: unknown) {
    if (find(user, path)?.digest === digest) note(path, digest, error instanceof Refused ? error.reason : 'file');
  }
  // Switching off never waits for anything and needs no exact version.
  const turnOff = (input: ServerAction) => act(input.generation, undefined, user => {
    const entry = find(user, input.path);
    if (!entry) throw new Refused('stale');
    failures.delete(input.path);
    if (entry.card.status !== 'off') db.servers(user).disable(refOf(entry));
    stop(input.path);
    return Promise.resolve();
  });
  const slots = (user: string, source: ServerSource) => serverKeys(source.value).map(label => keySlot(user, source, label).slot);
  const remove = (input: ServerAction) => act(input.generation, undefined, async user => {
    const { source } = exactly(user, input);
    const saved = Object.keys(db.servers(user).read(input.path)?.memory.keys ?? {});
    if (source.origin.kind !== 'user') throw new Refused('file');
    files.remove(source);
    failures.delete(input.path);
    stop(input.path);
    db.servers(user).forget(input.path);
    await erase([...new Set([...saved, ...slots(user, source), sessionSlot(user, source)])]);
  });

  /** `Authorization` is sent as `Bearer <key>` unless the file says otherwise, so a pasted «Bearer» is not needed twice. */
  function cleanKey(value: string, remote: boolean) {
    const text = value.trim().replace(remote ? /^bearer\s+/i : /^$/, '');
    if (remote ? !/^[\x21-\x7e]{1,16384}$/.test(text) : !text || /[\0\r\n]/.test(text)) throw new Refused('keyFormat');
    return text;
  }
  const setKey = (input: ServerKeyInput) => act(input.generation, input.path, async user => {
    let entry = exactly(user, input);
    const { source } = entry;
    const { value } = source;
    const clear = cleanKey(input.value, 'url' in value);
    const labels = serverKeys(value);
    let label = input.label ?? (labels.length === 1 ? labels[0] : undefined);
    if (!labels.length && 'url' in value) {
      // The address names no key yet: Flow writes the place for it into the file, and the key itself into the keychain.
      if (source.origin.kind !== 'user') throw new Refused('file');
      label = input.header ?? 'Authorization';
      const next: RemoteServer = { ...value, http_headers: { ...value.http_headers, [label]: (label.toLowerCase() === 'authorization' ? 'Bearer ' : '') + '${secret:' + label + '}' } };
      await save(keySlot(user, { ...source, value: next }, label).slot, clear);
      const ref = refOf(entry);
      files.header(source, next);
      const { entries } = readServerSources(home, sensitive, { kind: 'user' }, root);
      const written = entries.find(item => item.path === source.path);
      if (!written || !isDeepStrictEqual(written.value, next)) throw new Refused('stale');
      db.servers(user).carry(ref, serverDigest(written));
      entry = find(user, source.path)!;
    } else {
      if (!label || !labels.includes(label)) throw new Refused('key');
      await save(keySlot(user, source, label).slot, clear);
    }
    const { slot } = keySlot(user, entry.source, label);
    facts(user, input.path, entry.digest, memory => ({ keys: { ...memory.keys, [slot]: true } }));
    failures.delete(input.path);
    disconnect(input.path);
    const now = find(user, input.path)!;
    if (serverActive(now.card) && !missing(now)) await start(user, input.path);
  });

  const authenticate = (input: ServerAuthentication) => act(input.generation, input.path, async user => {
    const entry = exactly(user, input);
    const { source, digest } = entry;
    const { path, value } = source;
    const slot = sessionSlot(user, source);
    if (!('url' in value)) throw new Refused('file');
    if (input.action === 'signOut') {
      disconnect(path);
      await erase([slot]);
      facts(user, path, digest, () => ({ signedIn: false }));
      note(path, digest, 'signIn');
      return;
    }
    if (!upstream || !options.online()) throw new Refused('gateway');
    await agree(user, entry, input.generation);
    const answer = await guarded(path, undefined, signal => upstream.request({ kind: 'signIn', connection: connectionId(user, entry), url: value.url, timeout: 300_000,
      ...(value.scopes?.length && { scope: value.scopes.join(' ') }) }, { signal, browser: async page => {
      // The provider chose this address: it is only ever a page for the browser.
      if (addressProblem(new URL(page).origin) || !/^https?:$/.test(new URL(page).protocol)) throw new Refused('browser');
      await options.open(page);
    } })).catch(() => { throw new Refused('stale'); });
    if (answer.type !== 'signedIn') throw answer.type === 'failed' ? new Refused(answer.reason, answer.detail) : new Refused('protocol');
    if (owner(input.generation) !== user) throw new Refused('account');
    await save(slot, hideSession(answer.session));
    facts(user, path, digest, () => ({ signedIn: true }));
    disconnect(path);
    failures.delete(path);
    await start(user, path);
  });

  // Adding.
  const origin = { kind: 'user' as const };
  const pasted = (text: string) => parseServers(text, person.home);
  /** The server that already has this name, or the short name it gives. */
  function own(user: string, name: string) {
    const mine = read(user, true).entries.filter(item => item.source.origin.kind === 'user'), short = plainAlias(name);
    return mine.find(item => item.source.name.toLowerCase() === name.toLowerCase()) ?? mine.find(item => item.card.name === short);
  }
  function inspect({ generation, text }: ServerText): ServerInspection {
    const user = owner(generation);
    if (!user) throw new Error('No current account');
    const { servers, message } = pasted(text);
    return { ...(message && { message }), servers: servers.map<ServerDraft>(item => {
      if ('problem' in item) return { ok: false, name: item.name, message: item.problem.slice(0, 300) };
      const { name, value, given } = item;
      const draft = serverDraft.safeParse({ ok: true, name, variables: serverVariables(value), taken: !!own(user, name),
        ...('url' in value ? { transport: 'http', target: value.url } : { transport: 'stdio', target: commandLine(value), folder: launchFolder(value, person.home) }),
        keys: serverKeys(value).map(label => ({ label, given: given.has(label) })) });
      return draft.success && !sensitive(JSON.stringify(draft.data)) ? draft.data : { ok: false, name: 'Сервер', message: hidden };
    }) };
  }
  const add = (input: ServerSave) => act(input.generation, undefined, async user => {
    const { servers } = pasted(input.text);
    const paths: string[] = [];
    for (const { index, name, keys = {}, replace } of input.servers) {
      const item = servers[index];
      if (!item || 'problem' in item) throw new Refused('file');
      const { value } = item;
      const labels = serverKeys(value);
      const values = [...new Map([...item.given, ...Object.entries(keys)])].filter(([label]) => labels.includes(label)).map(([label, text]) => [label, cleanKey(text, 'url' in value)] as const);
      const previous = own(user, name);
      if (previous && (!replace || paths.includes(previous.source.path))) throw new Refused('name');
      if (previous && busy.has(previous.source.path)) throw new Refused('busy');
      let path: string;
      try { path = files.save(name, value, previous?.source); } catch (error) {
        const message = error instanceof Error ? error.message : '';
        throw new Refused(message === 'Too many files' ? 'limit' : message === 'Changed server file' ? 'stale' : 'file');
      }
      paths.push(path);
      const source = { path, name, origin, fingerprint: '', value };
      const next = [...slots(user, source), sessionSlot(user, source)];
      if (previous) {
        stop(path);
        failures.delete(path);
        await erase([...slots(user, previous.source), sessionSlot(user, previous.source)].filter(slot => !next.includes(slot)));
      }
      const entry = find(user, path);
      if (!entry) throw new Refused('file');
      for (const [label, clear] of values) {
        const { slot } = keySlot(user, entry.source, label);
        await save(slot, clear);
        facts(user, path, entry.digest, memory => ({ keys: { ...memory.keys, [slot]: true } }));
      }
    }
    return paths;
  });

  // Calls of agents.
  /** The server and its tool as they are now, or nothing when either is not what the agent was given. */
  function offered(user: string, ref: Pick<ServerCard, 'path' | 'digest' | 'revision'>, wire: string, fresh = false) {
    if (owner() !== user) return;
    const entry = find(user, ref.path, fresh);
    if (!entry || entry.digest !== ref.digest || entry.card.revision !== ref.revision || !serverActive(entry.card)) return;
    const tool = entry.tools.find(item => item.wire === wire && !item.unusable);
    return tool && { card: entry.card, tool, entry };
  }
  async function call(user: string, ref: Pick<ServerCard, 'path' | 'digest' | 'revision'>, tool: StoredTool, args: Record<string, unknown>,
    { signal, check }: { signal: AbortSignal; check: () => void }) {
    const { path, digest } = ref;
    const verify = () => {
      check();
      const now = offered(user, ref, tool.wire, true);
      if (!now || now.tool.access !== tool.access || now.tool.name !== tool.name) throw new ToolRefusal('denied');
      return now.entry;
    };
    const entry = verify();
    if (!upstream) throw new ExternalReadError('offline');
    const timeout = cut(1000 * (entry.source.value.tool_timeout_sec ?? 60), 1000, 85_000);
    return guarded(path, signal, async stopped => {
      let sent = false;
      const send = () => {
        sent = false;
        return upstream.request({ kind: 'call', connection: connectionId(user, entry), name: tool.wire, arguments: args, timeout },
          { signal: stopped, check() { verify(); sent = true; } });
      };
      let answer: UpstreamAnswer;
      try {
        answer = await send();
        // Closed after a while without calls, or restarted: the call was not made.
        if (answer.type === 'cold') { await connect(user, entry, stopped); verify(); answer = await send(); }
      } catch (error) {
        if (stopped.aborted || !(error instanceof Refused)) throw sent ? new ExternalReadError('offline', true) : error instanceof ToolRefusal ? error : new ToolRefusal('cancelled');
        answer = { type: 'failed', reason: error.reason, detail: error.detail };
        sent = false;
      }
      if (answer.type === 'result') { note(path, digest); return readResult(answer.data, sensitive); }
      const failed = answer.type === 'failed' ? answer : { reason: 'protocol' as const, detail: undefined, dispatched: undefined };
      // One slow or large answer says nothing about the server.
      if (!['timeout', 'tooLarge', 'busy', 'stale', 'gateway'].includes(failed.reason)) note(path, digest, failed.reason, failed.detail);
      // The gateway says what left it. A connection closed meanwhile says nothing about a call on it.
      throw new ExternalReadError(readFailures[failed.reason] ?? 'offline', sent && (!!failed.dispatched || failed.reason === 'stale' || failed.reason === 'gateway'));
    });
  }

  const known = (user: string) => owner() === user ? read(user).entries : [];
  function cancel() {
    for (const path of new Set([...running.keys(), ...[...connections.values()].map(item => item.path)])) stop(path);
    cached = undefined;
  }
  const handlers: Handlers = {
    'mcp.list': ({ generation }) => {
      const user = owner(generation);
      if (!user) throw new Error('No current account');
      cached = undefined;
      return scan(user);
    },
    'mcp.inspect': inspect, 'mcp.save': add, 'mcp.connect': turnOn, 'mcp.connectAll': turnOnAll, 'mcp.disable': turnOff, 'mcp.setKey': setKey, 'mcp.authenticate': authenticate, 'mcp.remove': remove,
  };
  const lists = new Map<string, { again: boolean; done: Promise<void> }>();
  async function relist(connection: string) {
    const item = connections.get(connection);
    if (!item || !upstream || owner() !== item.user) return;
    const answer = await upstream.request({ kind: 'list', connection, timeout: 30_000 }, { signal: AbortSignal.timeout(60_000) }).catch(() => undefined);
    const entry = find(item.user, item.path);
    if (answer?.type !== 'tools' || entry?.digest !== item.digest || !connections.has(connection)) return;
    remember(item.user, entry, answer.tools);
    news();
  }
  return {
    handlers, scan, offered, call,
    /** Every server with the parameters of its tools, and those of them that are on: only these are for agents. */
    known,
    active: (user: string) => known(user).filter(item => serverActive(item.card)),
    /** The files changed. Whatever runs for a declaration that is no longer there or confirmed ends now. */
    refresh() {
      cached = undefined;
      const user = owner();
      const now = user ? read(user).entries : [];
      for (const path of new Set([...connections.values()].map(item => item.path))) {
        const entry = now.find(item => item.source.path === path);
        if (!entry || (!serverActive(entry.card) && !busy.has(path)) || [...connections.values()].some(item => item.path === path && item.digest !== entry.digest)) stop(path);
      }
      options.changed();
    },
    cancel,
    /** The gateway stopped or works again. It has no connections then: the next call opens what it needs. */
    linked() {
      for (const [path, { reason }] of failures) if (reason === 'gateway') failures.delete(path);
      news();
    },
    /** News from the gateway about a connection. */
    renewed(connection: string, session: string) {
      const item = connections.get(connection);
      if (item) void save(item.slot, hideSession(session)).catch(() => { failures.set(item.path, { digest: item.digest, reason: 'vault' }); news(); });
    },
    /** A server may say so all the time: one list is read at a time, and one more for all that came meanwhile. */
    listed(connection: string) {
      const now = lists.get(connection);
      if (now) { now.again = true; return now.done; }
      const work = { again: false, done: Promise.resolve() };
      lists.set(connection, work);
      return work.done = (async () => {
        try { do { work.again = false; await relist(connection); } while (work.again); } finally { lists.delete(connection); }
      })();
    },
  };
}
export type McpServers = ReturnType<typeof mcpServers>;
