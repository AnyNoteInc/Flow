import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { TextDecoder } from 'node:util';
import { maxTerminals, terminalOutput, type BranchTerminal, type ChatState, type CommandKind, type EventChannel, type FlowEvents, type HostMessage,
  type RepositoryCommands, type TerminalInfo, type TerminalSize, type TerminalStart } from '@flow/shared';
import type { AgentCommand } from './agent-memory';
import type { Handlers } from './gateway';

type Identity = Pick<ChatState, 'threadId' | 'generation'>;
type Open = Identity & Pick<ChatState, 'session'>;
type Copy = { id: string; title: string; copy: { path: string; dir: string } };
type BranchPlace = { title: string; copy: Copy['copy']; commands: RepositoryCommands };
export interface TerminalOptions {
  invoke: (command: AgentCommand, timeoutMs?: number) => Promise<HostMessage>;
  /** The working copies of the open session, as `chat.changes` lists them; it throws for another session. */
  copies: (identity: Identity) => Promise<{ found: Copy[]; current: () => boolean }>;
  /** The chat as it is now: its thread, generation and the saved session it writes to. */
  chat: () => Open;
  publish: <E extends EventChannel>(channel: E, data: FlowEvents[E]) => void;
  /** The shell and its environment; `run`: a command it carries out and ends with. */
  profile: (run?: string) => Pick<TerminalStart, 'command' | 'env'>;
  /** Who is signed in now: of this generation, or whatever chat is open. */
  user: (generation?: number) => string | undefined;
  /** The working copy of a branch of the person's repository and its saved commands (S8-12). */
  branch: (input: { folder: string; branch: string }) => Promise<BranchPlace | undefined>;
}
/** A session's terminals end with it. A branch's outlive chats and sessions: they belong to the person who opened them. */
type Owner = { kind: 'session'; open: Open } | { kind: 'branch'; user: string };
type Terminal = TerminalInfo & { owner: Owner; chunks: string[]; length: number; end: number; decoder: TextDecoder };

// What a terminal printed stays in the core's memory for the panel to show again, never in logs or a database.
const keep = 512 * 1024;
const piece = terminalOutput.shape.data.maxLength!;
// Typing goes to the host in pieces that stay within its message limit, whatever the letters.
const typed = 16_384;

/**
 * A login shell runs the person's prompt, and prompts often call `git status`. The `.git` file of a working copy is the
 * agent's to write: one that pointed elsewhere could name a program for git to run. The shell opens only where `.git`
 * still points to Flow's own registration of the copy.
 */
function registered(copy: Copy['copy']) {
  try {
    const file = join(copy.path, '.git');
    return lstatSync(file).isFile() && readFileSync(file, 'utf8').trim() === 'gitdir: ' + copy.dir;
  } catch { return false; }
}
function pieces(text: string) {
  const parts: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + typed);
    // Never between the halves of a surrogate pair.
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
    parts.push(text.slice(start, end));
    start = end;
  }
  return parts;
}

/**
 * S7-06: the person's terminals. Each opens in a working copy of the open session and ends with it: another session,
 * a closed app or a stopped Codex host closes it. S8-12: one of a branch lasts until the person closes it, signs out or
 * removes the branch. The agent has no channel to these terminals.
 */
export function createTerminals(options: TerminalOptions) {
  const open = new Map<string, Terminal>();
  const same = (a: Identity, b: Identity) => a.threadId === b.threadId && a.generation === b.generation;
  // A terminal belongs to the session it was opened in; switching sessions keeps the chat's thread and generation.
  const mine = ({ owner }: Terminal) => {
    if (owner.kind === 'branch') return owner.user === options.user();
    const chat = options.chat();
    return same(owner.open, chat) && owner.open.session === chat.session;
  };
  const info = ({ id, copy, title, run, ended }: Terminal): TerminalInfo => ({ id, copy, title, ...(run && { run }), ...(ended && { ended }) });
  const of = (kind: Owner['kind']) => [...open.values()].filter(terminal => terminal.owner.kind === kind);
  /** Room for one more of the kind. Ended terminals stay to be read until there is none; live ones are never pushed out. */
  function room(kind: Owner['kind']) {
    const all = of(kind);
    if (all.filter(terminal => !terminal.ended).length >= maxTerminals) return false;
    for (const old of all.filter(terminal => terminal.ended).slice(0, Math.max(0, all.length - maxTerminals + 1))) open.delete(old.id);
    return true;
  }
  const start = (terminal: Terminal, cwd: string, size: TerminalSize, run?: string) =>
    request({ method: 'terminalOpen', terminal: terminal.id, start: { cwd, size, ...options.profile(run) } });
  function current(identity: Identity) {
    if (!same(identity, options.chat())) throw new Error('Чат недоступен.');
  }
  function signedIn(generation: number) {
    const user = options.user(generation);
    if (!user) throw new Error('Терминал недоступен.');
    return user;
  }
  function find(id: string, identity?: Identity) {
    const terminal = open.get(id);
    if (!terminal || !mine(terminal) || identity && !(terminal.owner.kind === 'session' && same(identity, terminal.owner.open)))
      throw new Error('Терминал недоступен.');
    return terminal;
  }
  async function request(command: AgentCommand) {
    const reply = await options.invoke(command, 15_000);
    if (reply.type !== 'ok') throw new Error(reply.type === 'fault' && reply.code === 'busy' ? 'Открыто слишком много терминалов.' : 'Терминал недоступен.');
  }
  async function stop(terminal: Terminal) {
    open.delete(terminal.id);
    if (!terminal.ended) await options.invoke({ method: 'terminalClose', terminal: terminal.id }, 5000).catch(() => {});
  }
  function ended(terminal: Terminal, code: number | null) {
    if (terminal.ended) return;
    terminal.ended = { code };
    terminal.decoder = new TextDecoder();
    options.publish('terminal.exit', { id: terminal.id, code });
  }
  function print(terminal: Terminal, text: string) {
    for (let start = 0; start < text.length; start += piece) {
      const data = text.slice(start, start + piece);
      terminal.chunks.push(data);
      terminal.length += data.length;
      terminal.end += data.length;
      while (terminal.length > keep && terminal.chunks.length > 1) terminal.length -= terminal.chunks.shift()!.length;
      options.publish('terminal.output', { id: terminal.id, data, end: terminal.end });
    }
  }

  const handlers: Handlers = {
    'terminal.list': input => {
      current(input);
      return of('session').filter(mine).map(info);
    },
    'terminal.open': async input => {
      current(input);
      // The saved session as it was when the copies were looked up. `still()` compares thread and generation only, which
      // a switch of sessions keeps: a switch during the await would record a copy of the old session under the new one.
      const session = options.chat().session;
      const { found, current: still } = await options.copies(input);
      if (options.chat().session !== session) throw new Error('Чат недоступен.');
      const copy = found.find(item => item.id === input.copy);
      if (!copy || !registered(copy.copy)) throw new Error('Рабочая папка недоступна.');
      if (!room('session')) throw new Error('Открыто слишком много терминалов.');
      const terminal: Terminal = { id: randomUUID(), copy: copy.id, title: copy.title,
        owner: { kind: 'session', open: { threadId: input.threadId, generation: input.generation, session } },
        chunks: [], length: 0, end: 0, decoder: new TextDecoder() };
      open.set(terminal.id, terminal);
      try {
        await start(terminal, copy.copy.path, input.size);
        if (!still() || !mine(terminal) || open.get(terminal.id) !== terminal) throw new Error('Чат недоступен.');
      } catch (error) {
        void stop(terminal);
        throw error;
      }
      return info(terminal);
    },
    'terminal.attach': input => {
      const terminal = find(input.id, input);
      return { data: terminal.chunks.join(''), end: terminal.end };
    },
    'repos.terminals': ({ generation }) => {
      signedIn(generation);
      return of('branch').filter(mine).map(info);
    },
    'repos.openTerminal': async (input): Promise<BranchTerminal> => {
      const user = signedIn(input.generation);
      const place = await options.branch(input);
      if (!place) return { ok: false, reason: 'missing' };
      if (!registered(place.copy)) return { ok: false, reason: 'changed' };
      const run = input.run && place.commands[input.run];
      if (input.run && !run) return { ok: false, reason: 'command' };
      // The person may have signed out while the copy was looked up.
      if (options.user() !== user) return { ok: false, reason: 'failed' };
      if (!room('branch')) return { ok: false, reason: 'limit' };
      const terminal: Terminal = { id: randomUUID(), copy: input.branch, title: place.title, ...(input.run && { run: input.run satisfies CommandKind }),
        owner: { kind: 'branch', user }, chunks: [], length: 0, end: 0, decoder: new TextDecoder() };
      open.set(terminal.id, terminal);
      try {
        await start(terminal, place.copy.path, input.size, run ?? undefined);
        if (mine(terminal) && open.get(terminal.id) === terminal) return { ok: true, terminal: info(terminal) };
      } catch { /* The host said no; the window learns that it did not start. */ }
      void stop(terminal);
      return { ok: false, reason: 'failed' };
    },
    'repos.attachTerminal': ({ generation, id }) => {
      signedIn(generation);
      const terminal = find(id);
      if (terminal.owner.kind !== 'branch') throw new Error('Терминал недоступен.');
      return { data: terminal.chunks.join(''), end: terminal.end };
    },
    'terminal.input': async ({ id, data }) => {
      const terminal = find(id);
      if (terminal.ended) throw new Error('Терминал закрыт.');
      for (const part of pieces(data)) await request({ method: 'terminalWrite', terminal: id, data: Buffer.from(part, 'utf8').toString('base64') });
      return null;
    },
    'terminal.resize': async ({ id, size }) => {
      const terminal = find(id);
      if (!terminal.ended) await request({ method: 'terminalResize', terminal: id, size: size satisfies TerminalSize });
      return null;
    },
    'terminal.close': ({ id }) => {
      void stop(find(id));
      return null;
    },
  };
  return {
    handlers,
    receive(message: Extract<HostMessage, { type: 'terminalOutput' | 'terminalExit' }>) {
      const terminal = open.get(message.terminal);
      if (!terminal || terminal.ended) return;
      if (message.type === 'terminalExit') {
        const rest = terminal.decoder.decode();
        if (rest) print(terminal, rest);
        ended(terminal, message.code);
      } else {
        const text = terminal.decoder.decode(Buffer.from(message.data, 'base64'), { stream: true });
        if (text) print(terminal, text);
      }
    },
    /** Another session took the chat: its terminals end with it. */
    sync() {
      for (const terminal of of('session')) if (!mine(terminal)) void stop(terminal);
    },
    /** Another person signed in, or nobody is: the terminals of the branches were somebody else's. */
    signedIn(user: string | undefined) {
      for (const terminal of of('branch')) if (terminal.owner.kind === 'branch' && terminal.owner.user !== user) void stop(terminal);
    },
    /** The working copy is about to be removed: every shell in it ends first. */
    async leave(copy: string) {
      await Promise.all([...open.values()].filter(terminal => terminal.copy === copy).map(stop));
    },
    /** The Codex host stopped, and its app-server took the shells along. */
    lost() {
      for (const terminal of open.values()) ended(terminal, null);
    },
    close() {
      for (const terminal of [...open.values()]) void stop(terminal);
    },
  };
}

const passed = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'USER', 'LOGNAME', 'TMPDIR', 'SSH_AUTH_SOCK', 'HTTP_PROXY', 'HTTPS_PROXY',
  'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', '__CF_USER_TEXT_ENCODING',
  'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP'];
/**
 * The person's own shell, as a terminal app would start it: their home, a login shell and the usual variables. Nothing of
 * Flow's own goes along: no FLOW_* or CODEX_* variable, no Electron or Node setting, no token.
 */
export function terminalProfile(source: NodeJS.ProcessEnv = process.env, account = userInfo(), run?: string): Pick<TerminalStart, 'command' | 'env'> {
  const env: Record<string, string> = {};
  for (const key of passed) if (source[key]) env[key] = source[key]!;
  if (process.platform === 'win32') return { command: [env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe', ...run ? ['/s', '/c', run] : []], env: { ...env, TERM: 'xterm-256color' } };
  let shells: string[] = [];
  try { shells = readFileSync('/etc/shells', 'utf8').split('\n').map(line => line.trim()).filter(line => line.startsWith('/')); } catch { /* none listed */ }
  const shell = [source.SHELL, account.shell].find(path => !!path && isAbsolute(path) && shells.includes(path) && existsSync(path)) ??
    (existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/sh');
  return {
    // A saved command finds what a typed one does: many set their PATH (nvm, for one) only in the file of an interactive shell.
    command: run ? [shell, '-lic', run] : [shell, '-l'],
    env: { LANG: 'en_US.UTF-8', ...env, HOME: account.homedir, SHELL: shell, TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'Flow' },
  };
}
/** In tests the shell reads no profile of the person and keeps its home in the test FLOW_HOME. */
export function testTerminalProfile(home: string, run?: string): Pick<TerminalStart, 'command' | 'env'> {
  const folder = join(home, 'state', 'terminal-test');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  return { command: ['/bin/sh', ...run ? ['-c', run] : ['-i']], env: { HOME: folder, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', TERM: 'xterm-256color', PS1: '$ ' } };
}
