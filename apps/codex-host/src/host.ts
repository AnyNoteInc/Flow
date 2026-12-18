import { CodexError, CodexSession, type Transport } from '@flow/codex-client';
import { hostMessage, hostRequest, smokePrompt, type ComputerPluginName, type HostMessage } from '@flow/shared';

export interface HostOptions {
  cwd: string;
  home: string;
  version: string;
  transport: () => Transport;
  smoke?: boolean;
  verifyComputer?: () => boolean;
  prepareComputer?: () => Promise<ComputerPluginName>;
  post: (message: HostMessage) => void;
  restartDelay?: number;
}

export function createHost(options: HostOptions) {
  let connection: Promise<CodexSession> | undefined;
  let closing = false;
  let retry: NodeJS.Timeout | undefined;
  let failures = 0;
  const send = (message: HostMessage) => options.post(hostMessage.parse(message));

  function connect() {
    if (closing) throw new CodexError('offline');
    if (connection) return connection;
    clearTimeout(retry);
    const session = new CodexSession(options.transport(), {
      smoke: options.smoke, cwd: options.cwd, home: options.home, version: options.version,
      onAccount: status => send({ type: 'account', ...status }),
      onExit() {
        if (closing) return;
        connection = undefined;
        void session.close();
        send({ type: 'fault', code: 'offline' });
        if (++failures > 3) return;
        retry = setTimeout(() => {
          void Promise.resolve().then(connect).then(async client => {
            const status = await client.account();
            send({ type: 'restarted' });
            send({ type: 'account', ...status });
          }).catch(() => {});
        }, options.restartDelay ?? (500 * 2 ** (failures - 1)));
      },
    });
    const pending = session.initialize().then(() => session).catch(async error => {
      if (connection === pending) connection = undefined;
      await session.close();
      throw error;
    });
    connection = pending;
    return pending;
  }

  async function close() {
    closing = true;
    clearTimeout(retry);
    const session = await connection?.catch(() => undefined);
    await session?.close();
  }

  async function handle(raw: unknown) {
    const parsed = hostRequest.safeParse(raw);
    if (!parsed.success) return;
    const request = parsed.data;
    const { id } = request;
    try {
      if (request.method === 'shutdown') {
        await close();
        return send({ id, type: 'ok' });
      }
      const client = await connect();
      switch (request.method) {
        case 'computerStatus':
          if (options.smoke) throw new CodexError('unauthorized');
          if (!options.verifyComputer?.()) return send({ id, type: 'computer', plugin: {
            installed: false, enabled: false, blocked: false, mcpReady: false,
          } });
          return send({ id, type: 'computer', plugin: await client.computerUse() });
        case 'computerReload':
        case 'computerInstall':
          if (!options.prepareComputer || !options.verifyComputer) throw new CodexError('unauthorized');
          return send({ id, type: 'computer', plugin: await client.computerUse({
            action: request.method === 'computerReload' ? 'reload' : 'install',
            prepare: options.prepareComputer, verify: options.verifyComputer,
          }) });
        case 'login': {
          if (request.auth === 'apiKey' && (options.smoke || !request.apiKey)) throw new CodexError('unauthorized');
          const url = await client.login(request.auth === 'apiKey' ? request.apiKey : undefined);
          if (url) return send({ id, type: 'loginUrl', url });
          break;
        }
        case 'logout': await client.logout(); break;
        case 'send': {
          if (options.smoke && request.text !== smokePrompt) throw new CodexError('unauthorized');
          const text = await client.send(request.threadId, request.text, request.memory);
          return send({ id, type: 'answer', text });
        }
        case 'memory':
          await client.setMemory(request.threadId, request.enabled);
          return send({ id, type: 'ok' });
        case 'memoryReset':
          await client.resetMemory();
          return send({ id, type: 'ok' });
        case 'newThread':
          await client.release(request.threadId);
          return send({ id, type: 'ok' });
        case 'cancel':
          await client.cancel(request.threadId);
          return send({ id, type: 'ok' });
      }
      const status = await client.account();
      failures = 0;
      send({ type: 'account', id, ...status });
    } catch (error) {
      send({ type: 'fault', id, code: error instanceof CodexError ? error.code : 'failed' });
    }
  }
  return { handle, close };
}
