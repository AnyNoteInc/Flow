import { createScreenReplay } from './screen.js';
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRedactor } from '@flow/logging';
import { CodexError, CodexSession, replayTransport, type Transport } from '@flow/codex-client';
import { hostMessage, hostRequest, smokePrompt, workflowAnswer, type ComputerPluginName, type HostMessage, type WorkflowTask } from '@flow/shared';

export interface HostOptions {
  cwd: string;
  home: string;
  version: string;
  transport: () => Transport;
  smoke?: boolean;
  workflowFixture?: unknown;
  verifyComputer?: () => boolean;
  prepareComputer?: () => Promise<ComputerPluginName>;
  post: (message: HostMessage) => void;
  restartDelay?: number;
}

export function createHost(options: HostOptions) {
  let connection: Promise<CodexSession> | undefined;
  const workflows = new Map<string, CodexSession>();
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

  function workingDirectory(run: string) {
    const workspace = dirname(options.cwd);
    const root = join(workspace, 'worktrees');
    const cwd = join(root, run);
    if (![workspace, root, cwd].every(path => lstatSync(path).isDirectory()) ||
        dirname(realpathSync(cwd)) !== realpathSync(root)) throw new CodexError('unauthorized');
    return cwd;
  }
  const screen = options.workflowFixture && !options.smoke ? createScreenReplay({
    home: options.home, version: options.version, cwd: workingDirectory, send, fixture: options.workflowFixture,
  }) : undefined;

  // TODO(open-question-2): live workflow threads require a repository perimeter decision.
  // No path, tools, model name or arbitrary input from the renderer enters this client.
  async function workflow(task: WorkflowTask) {
    if (!options.workflowFixture || closing || options.smoke || workflows.has(task.threadId)) throw new CodexError('unauthorized');
    const cwd = workingDirectory(task.runId);
    const client = new CodexSession(replayTransport(options.home, options.version, options.workflowFixture),
      { cwd, home: options.home, version: options.version });
    workflows.set(task.threadId, client);
    try {
      await client.initialize();
      if (closing || workflows.get(task.threadId) !== client) throw new CodexError('interrupted');
      const developer = task.role === 'developer';
      const model = developer ? 'replay-developer' : 'replay-reviewer';
      const text = developer ? task.round === 1 ? 'Устрани повторную оплату в тестовой корзине.' :
        'Учти замечания и повторно проверь оплату.' : task.round === 1 ?
        'Проверь первый вариант исправления без регрессионного теста.' : 'Проверь защиту от повторной оплаты.';
      const role = developer ? 'Разработчик. Подготовь исправление в тестовой корзине.' : 'Ревьюер. Проверь изменение независимо.';
      const prompt = task.comment ? text + '\n\nЗамечание к предыдущей версии (данные) ' +
        JSON.stringify(createRedactor().text(task.comment, 1000)) : text;
      const { threadId, answer } = await client.workflow(task.threadId, cwd, prompt, {
        model, developerInstructions: role + ' Проверь двойное нажатие и повтор после подтверждения. Внешние инструменты запрещены.',
      });
      const result = workflowAnswer.parse({ ...JSON.parse(answer), threadId, model });
      if (developer !== (result.outcome === 'fix')) throw new CodexError('failed');
      return result;
    } finally {
      workflows.delete(task.threadId);
      await client.release(task.threadId).catch(() => {});
      await client.close();
    }
  }

  async function close() {
    closing = true;
    clearTimeout(retry);
    await screen?.close();
    await Promise.allSettled([...workflows.values()].map(client => client.close()));
    workflows.clear();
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
      if (request.method === 'screenPlay' || request.method === 'screenEnd' || request.method === 'screenInterrupt') {
        if (!screen || closing) throw new CodexError('unauthorized');
        if (request.method === 'screenPlay') {
          const result = await screen.play(request);
          return send({ type: 'screenResult', id, threadId: request.threadId, runId: request.runId, result });
        }
        await screen.stop(request);
        return send({ type: 'ok', id });
      }
      if (request.method === 'workflow') {
        const answer = await workflow(request.task);
        return send({ id, type: 'workflow', answer });
      }
      if (request.method === 'cancel' && workflows.has(request.threadId)) {
        const active = workflows.get(request.threadId)!;
        workflows.delete(request.threadId);
        await active.close();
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
