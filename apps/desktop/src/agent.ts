import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { app, shell, utilityProcess } from 'electron';
import { prepareCodex } from '@flow/config';
import type { Redactor, SessionLogger } from '@flow/logging';
import { hostMessage, hostRequest, smokePrompt, type HostRequest, type HostMessage,
  type AuthStatus, type ChatState, type FlowEvents, type EventChannel } from '@flow/shared';
import type { Handlers } from './gateway';
import { loginUrl } from './oauth';
import type { Vault } from './secrets';

declare const CODEX_VERSION: string;
type WithoutId<T> = T extends { id: string } ? Omit<T, 'id'> : never;
type Command = WithoutId<HostRequest>;
type Pending = (reply: HostMessage) => void;
interface Options {
  home: string;
  vault: Vault;
  logs: SessionLogger;
  redactor: Redactor;
  publish: <E extends EventChannel>(channel: E, data: FlowEvents[E]) => void;
}

export function startAgent({ home, vault, logs, redactor, publish }: Options) {
  const paths = prepareCodex(home);
  const requested = process.env.FLOW_CODEX_MODE;
  const mode = !app.isPackaged && (requested === 'replay' || requested === 'smoke') ? requested : 'live';
  const binary = join(app.isPackaged ? process.resourcesPath : join(__dirname, '..', 'vendor'),
    'codex', 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex');
  const offline: AuthStatus = { available: false, online: false, method: null, mode, version: CODEX_VERSION };
  let account = offline;
  let generation = 0;
  const chat: ChatState = { threadId: 'main', busy: false, messages: [] };
  const pending = new Map<string, Pending>();
  let worker: Electron.UtilityProcess | undefined;
  let closing = false;
  let restarts = 0;
  let scheduled: NodeJS.Timeout | undefined;

  function updateAccount(value: AuthStatus, reset = false) {
    if (reset || (account.available && (!value.available || value.method !== account.method))) {
      generation++;
      chat.messages = [];
      chat.busy = false;
      delete chat.error;
      publish('chat.changed', chat);
    }
    account = value;
    publish('auth.changed', account);
  }
  function disconnect() {
    for (const settle of [...pending.values()]) settle({ type: 'fault', code: 'offline' });
    updateAccount(offline);
  }
  function receive(raw: unknown) {
    const result = hostMessage.safeParse(raw);
    if (!result.success) return;
    const message = result.data;
    if (message.type === 'account') {
      updateAccount({ ...offline, online: true, method: message.method, available: !!message.method, pending: message.pending }, message.reset);
    }
    if (message.type === 'restarted') {
      logs.log('warn', 'server.restarted', 'Сервер Codex перезапущен', { source: 'codex-host' });
      return;
    }
    if (message.id) pending.get(message.id)?.(message);
    else if (message.type === 'fault') disconnect();
  }
  function spawnHost() {
    if (closing || worker || (mode !== 'replay' && !existsSync(binary))) return;
    const env: NodeJS.ProcessEnv = {
      HOME: paths.profile, USERPROFILE: paths.profile, CODEX_HOME: paths.home,
      FLOW_CODEX_MODE: mode, FLOW_CODEX_VERSION: CODEX_VERSION, FLOW_CODEX_BINARY: binary, FLOW_CHAT_CWD: paths.cwd,
    };
    for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'LANG', 'LC_ALL', 'HTTPS_PROXY', 'HTTP_PROXY',
      'NO_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    const child = utilityProcess.fork(join(__dirname, 'codex-host.cjs'), [], {
      serviceName: 'Flow Codex', env, cwd: paths.cwd, stdio: 'ignore',
    });
    worker = child;
    child.on('message', receive);
    child.once('exit', () => {
      if (worker !== child) return;
      worker = undefined;
      disconnect();
      if (closing) return;
      logs.log('error', 'host.exit', 'Процесс Codex остановлен', { source: 'codex-host' });
      if (++restarts <= 3) scheduled = setTimeout(() => { void status(); }, 500 * 2 ** (restarts - 1));
    });
  }

  async function invoke(command: Command, timeoutMs = 35_000): Promise<HostMessage> {
    if (!closing) spawnHost();
    const child = worker;
    if (!child) return { type: 'fault', code: 'offline' };
    const id = randomUUID();
    const raw = hostRequest.parse({ ...command, id });
    return new Promise(resolve => {
      const timer = setTimeout(() => settle({ type: 'fault', code: 'timeout' }), timeoutMs);
      function settle(reply: HostMessage) {
        pending.delete(id);
        clearTimeout(timer);
        resolve(reply);
      }
      pending.set(id, settle);
      try { child.postMessage(raw); } catch { settle({ type: 'fault', code: 'offline' }); }
    });
  }

  async function status() {
    const result = await invoke({ method: 'status' });
    if (result.type === 'fault') updateAccount(offline);
    return account;
  }

  function ensureThread(id: string) {
    if (id !== chat.threadId) throw new Error('Неизвестный чат.');
  }

  function finish(reply: HostMessage) {
    chat.busy = false;
    if (reply.type === 'answer') {
      chat.messages.push({ role: 'assistant', text: redactor.text(reply.text, 256_000) });
      logs.log('info', 'turn.completed', 'Ответ Codex получен', { source: 'codex-host' });
    } else {
      chat.error = reply.type === 'fault' && reply.code !== 'busy' ? reply.code : 'failed';
      logs.log('warn', 'turn.failed', 'Запрос Codex прерван', { source: 'codex-host', data: { reason: chat.error } });
    }
    chat.messages = chat.messages.slice(-100);
    publish('chat.changed', chat);
  }

  const handlers: Handlers = {
    'auth.status': status,
    'auth.signIn': async ({ method }) => {
      if (account.available || account.pending) return account;
      const key = method === 'apiKey' && mode !== 'replay'
        ? await vault.resolve('${secret:openai}', new Set(['openai'])) : undefined;
      const reply = await invoke({ method: 'login', auth: method, apiKey: typeof key === 'string' ? key : undefined });
      if (reply.type === 'loginUrl' && method === 'chatgpt' && mode !== 'replay') {
        try {
          await shell.openExternal(loginUrl(reply.url));
        } catch {
          await invoke({ method: 'logout' });
          throw new Error('Не удалось открыть страницу входа.');
        }
        if (!account.available) updateAccount({ ...offline, online: true, pending: true });
      } else if (reply.type !== 'account') throw new Error('Не удалось начать вход.');
      return account;
    },
    'auth.signOut': async () => {
      if (chat.busy) throw new Error('Чат занят.');
      const reply = await invoke({ method: 'logout' });
      if (reply.type !== 'account') throw new Error('Не удалось завершить сеанс.');
      chat.messages = [];
      delete chat.error;
      publish('chat.changed', chat);
      return account;
    },
    'chat.state': id => { ensureThread(id); return chat; },
    'chat.send': ({ threadId, text }) => {
      ensureThread(threadId);
      if (chat.busy || !account.available) throw new Error('Чат недоступен.');
      const safe = redactor.text(text.trim(), 16_000);
      if (mode === 'smoke' && safe !== smokePrompt) throw new Error('Допустим только проверочный запрос.');
      if (safe !== text.trim()) throw new Error('Возможные секретные данные.');
      chat.busy = true;
      delete chat.error;
      chat.messages = [...chat.messages.slice(-98), { role: 'user', text: safe }];
      publish('chat.changed', chat);
      logs.log('info', 'turn.start', 'Сообщение передано Codex', { source: 'codex-host' });
      const started = generation;
      const settle = (reply: HostMessage) => { if (generation === started) finish(reply); };
      void invoke({ method: 'send', threadId, text: safe }, 165_000).then(settle,
        () => settle({ type: 'fault', code: 'offline' }));
      return null;
    },
    'chat.cancel': async id => {
      ensureThread(id);
      if (chat.busy) await invoke({ method: 'cancel', threadId: id });
      return null;
    },
  };

  async function close() {
    closing = true;
    clearTimeout(scheduled);
    if (worker) {
      await invoke({ method: 'shutdown' }, 4000);
      worker?.kill();
    }
  }
  return { handlers, status, close };
}
