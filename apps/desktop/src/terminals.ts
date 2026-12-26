import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { TextDecoder } from 'node:util';
import { maxTerminals, terminalOutput, type ChatState, type EventChannel, type FlowEvents, type HostMessage, type TerminalInfo,
  type TerminalSize, type TerminalStart } from '@flow/shared';
import type { AgentCommand } from './agent-memory';
import type { Handlers } from './gateway';

type Identity = Pick<ChatState, 'threadId' | 'generation'>;
type Open = Identity & Pick<ChatState, 'session'>;
type Copy = { id: string; title: string; copy: { path: string; dir: string } };
export interface TerminalOptions {
  invoke: (command: AgentCommand, timeoutMs?: number) => Promise<HostMessage>;
  /** The working copies of the open session, as `chat.changes` lists them; it throws for another session. */
  copies: (identity: Identity) => Promise<{ found: Copy[]; current: () => boolean }>;
  /** The chat as it is now: its thread, generation and the saved session it writes to. */
  chat: () => Open;
  publish: <E extends EventChannel>(channel: E, data: FlowEvents[E]) => void;
  /** The shell and its environment. */
  profile: () => Pick<TerminalStart, 'command' | 'env'>;
}
type Terminal = TerminalInfo & { session: Open; chunks: string[]; length: number; end: number; decoder: TextDecoder };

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
 * a closed app or a stopped Codex host closes it. The agent has no channel to these terminals.
 */
export function createTerminals(options: TerminalOptions) {
  const open = new Map<string, Terminal>();
  const same = (a: Identity, b: Identity) => a.threadId === b.threadId && a.generation === b.generation;
  // A terminal belongs to the session it was opened in; switching sessions keeps the chat's thread and generation.
  const mine = (terminal: Terminal) => { const chat = options.chat(); return same(terminal.session, chat) && terminal.session.session === chat.session; };
  const info = ({ id, copy, title, ended }: Terminal): TerminalInfo => ({ id, copy, title, ...(ended && { ended }) });
  function current(identity: Identity) {
    if (!same(identity, options.chat())) throw new Error('Чат недоступен.');
  }
  function find(id: string, identity?: Identity) {
    const terminal = open.get(id);
    if (!terminal || !mine(terminal) || identity && !same(identity, terminal.session))
      throw new Error('Терминал недоступен.');
    return terminal;
  }
  async function request(command: AgentCommand) {
    const reply = await options.invoke(command, 15_000);
    if (reply.type !== 'ok') throw new Error(reply.type === 'fault' && reply.code === 'busy' ? 'Открыто слишком много терминалов.' : 'Терминал недоступен.');
  }
  function stop(terminal: Terminal) {
    open.delete(terminal.id);
    if (!terminal.ended) void options.invoke({ method: 'terminalClose', terminal: terminal.id }, 5000).catch(() => {});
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
      return [...open.values()].filter(mine).map(info);
    },
    'terminal.open': async input => {
      current(input);
      // Ended terminals stay to be read until there is no room; live ones are never pushed out.
      const all = [...open.values()];
      if (all.filter(terminal => !terminal.ended).length >= maxTerminals) throw new Error('Открыто слишком много терминалов.');
      // The saved session as it was when the copies were looked up. `still()` compares thread and generation only, which
      // a switch of sessions keeps: a switch during the await would record a copy of the old session under the new one.
      const session = options.chat().session;
      const { found, current: still } = await options.copies(input);
      if (options.chat().session !== session) throw new Error('Чат недоступен.');
      const copy = found.find(item => item.id === input.copy);
      if (!copy || !registered(copy.copy)) throw new Error('Рабочая папка недоступна.');
      for (const old of all.filter(terminal => terminal.ended)) if (open.size >= maxTerminals) open.delete(old.id);
      const terminal: Terminal = { id: randomUUID(), copy: copy.id, title: copy.title,
        session: { threadId: input.threadId, generation: input.generation, session },
        chunks: [], length: 0, end: 0, decoder: new TextDecoder() };
      open.set(terminal.id, terminal);
      try {
        await request({ method: 'terminalOpen', terminal: terminal.id, start: { cwd: copy.copy.path, size: input.size, ...options.profile() } });
        if (!still() || !mine(terminal) || open.get(terminal.id) !== terminal) throw new Error('Чат недоступен.');
      } catch (error) {
        stop(terminal);
        throw error;
      }
      return info(terminal);
    },
    'terminal.attach': input => {
      const terminal = find(input.id, input);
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
      stop(find(id));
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
      for (const terminal of [...open.values()]) if (!mine(terminal)) stop(terminal);
    },
    /** The Codex host stopped, and its app-server took the shells along. */
    lost() {
      for (const terminal of open.values()) ended(terminal, null);
    },
    close() {
      for (const terminal of [...open.values()]) stop(terminal);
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
export function terminalProfile(source: NodeJS.ProcessEnv = process.env, account = userInfo()): Pick<TerminalStart, 'command' | 'env'> {
  const env: Record<string, string> = {};
  for (const key of passed) if (source[key]) env[key] = source[key]!;
  if (process.platform === 'win32') return { command: [env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe'], env: { ...env, TERM: 'xterm-256color' } };
  let shells: string[] = [];
  try { shells = readFileSync('/etc/shells', 'utf8').split('\n').map(line => line.trim()).filter(line => line.startsWith('/')); } catch { /* none listed */ }
  const shell = [source.SHELL, account.shell].find(path => !!path && isAbsolute(path) && shells.includes(path) && existsSync(path)) ??
    (existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/sh');
  return {
    command: [shell, '-l'],
    env: { LANG: 'en_US.UTF-8', ...env, HOME: account.homedir, SHELL: shell, TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'Flow' },
  };
}
/** In tests the shell reads no profile of the person and keeps its home in the test FLOW_HOME. */
export function testTerminalProfile(home: string): Pick<TerminalStart, 'command' | 'env'> {
  const folder = join(home, 'state', 'terminal-test');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  return { command: ['/bin/sh', '-i'], env: { HOME: folder, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', TERM: 'xterm-256color', PS1: '$ ' } };
}
