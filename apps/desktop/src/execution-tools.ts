import { recordedIssueMatches } from '@flow/integrations';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Storage } from '@flow/db';
import type { RunQueue } from '@flow/engine';
import type { Redactor, SessionLogger } from '@flow/logging';
import type { ToolContext } from '@flow/mcp';
import {
  commChannel, commandContent, executionAction, executionInputs, sameRevision, type CommandContent, type ExecutionAction,
  type RunSummary, type GraphRevision,
} from '@flow/shared';
import type { CommandReview } from './command-review';
import type { WorkflowCatalog } from './workflow-catalog';
import type { WorkflowDeployments } from './deployments';
import { toolCatalog } from './tool-catalog';

interface Options {
  db: Storage;
  deploy: Pick<WorkflowDeployments, 'state' | 'enqueue'>;
  queue: Pick<RunQueue, 'cancel' | 'enqueue'>;
  catalog: WorkflowCatalog;
  commands: CommandReview;
  logs: Pick<SessionLogger, 'query'>;
  redactor: Redactor;
  builtinReady(): boolean;
}
const tool = { start: 'workflow_run', stop: 'execution_stop', retry: 'execution_retry' } as const;
const consequence = {
  start: 'Новый прогон займёт свободный слот. Отправки требуют отдельного решения.',
  stop: 'Прогон остановится. Неиспользованные запросы на одобрение утратят силу.',
  retry: 'Новый прогон получит те же входные данные. Предыдущие разрешения и решения не переносятся.',
};

/** What a wait found is the text of a page or a tool: the next steps of the run do not get it, and a chat gets it as such. */
export function told(kind: string, summary: string, step: boolean) {
  if (kind !== 'wait') return { summary };
  return step ? { summary: summary.startsWith('Условие выполнено') ? 'Условие выполнено' : 'Ожидание закончилось' } : { summary, untrusted: true };
}
export function executionTools({ db, deploy, queue, catalog, commands, builtinReady, logs, redactor }: Options) {
  const { tools, add } = toolCatalog(executionInputs);
  const clean = (value: string, length: number) => {
    const safe = redactor.text(value);
    if (redactor.containsSecret(safe)) return '[скрыто]';
    return safe.length <= length ? safe : safe.slice(0, length - 1) + '…';
  };
  function scoped(id: string, ctx: ToolContext) {
    const run = db.runs.get(id);
    if (commChannel.safeParse(run.event.source).success || (ctx.subject.workflowId && run.workflowId !== ctx.subject.workflowId) ||
        (ctx.subject.runId && ctx.subject.runId !== id)) throw new Error('Outside thread scope');
    return run;
  }
  function preview(row: RunSummary) {
    const { id, workflowId, version, retryOf, status, priority, startedAt, createdAt, finishedAt } = row;
    return { id, workflowId, version, retryOf, status, priority, startedAt, createdAt, finishedAt,
      source: row.event.source, title: clean(row.event.title, 120), project: clean(row.event.project, 64) };
  }
  add('execution_list', 'Последние прогоны с фильтром по процессу и состоянию', (input, ctx) => {
    if (ctx.subject.workflowId && input.workflowId && input.workflowId !== ctx.subject.workflowId)
      throw new Error('Outside thread scope');
    return { items: db.runs.recent({ ...input, workflowId: ctx.subject.workflowId ?? input.workflowId }).map(preview) };
  });
  add('execution_get', 'Состояние и краткие результаты последних шагов прогона', ({ id }, ctx) => {
    const run = scoped(id, ctx);
    const { steps } = db.runs.detail(id);
    return { ...preview(run), omitted: Math.max(0, steps.length - 30),
      steps: steps.slice(-30).map(({ kind, nodeId, status, summary, model, startedAt, finishedAt }) =>
        ({ kind, nodeId, status, ...summary && told(kind, clean(summary, 200), !!ctx.subject.runId), model: model && clean(model, 60), startedAt, finishedAt })) };
  });
  add('execution_logs', 'Очищенные последние сообщения журнала прогона', async ({ id, limit = 30 }, ctx) => {
    scoped(id, ctx);
    const rows = await logs.query({ kind: 'run', source: id, run: id });
    ctx.check();
    return { items: rows.filter(line => line.run === id).slice(0, limit)
      .map(({ ts, level, event, msg }) => ({ ts, level, event: clean(event, 100), message: clean(msg, 240) })) };
  });

  function published(id: string, version: GraphRevision | null) {
    if (!version) return id === 'sentry-fix' && builtinReady();
    const record = catalog.get(id);
    return record.published?.graph.trigger.kind !== 'message' && record.applied?.status === 'active' && sameRevision(record.applied, version) &&
      sameRevision(record.published, version) && !record.conflict && deploy.state(id) === 'ready';
  }
  function matches(run: RunSummary | undefined, id: string, action: ExecutionAction) {
    return run && run.workflowId === id && sameRevision(run.version, action.version) &&
      isDeepStrictEqual(run.event, action.event) && run.priority === action.priority;
  }
  function current(command: CommandContent) {
    const { action, workflowId: id } = command;
    if (command.role === 'rule' || action.kind !== 'execution' || tool[action.operation] !== command.tool ||
        db.permissions.policy(command.role, command.tool) === 'deny' ||
        command.rights !== db.publications.rights(id) || redactor.containsSecret(JSON.stringify(action.event))) return false;
    if (action.operation === 'stop') {
      const run = db.runs.get(action.runId);
      return !!matches(run, id, action) && run.status === action.priorStatus;
    }
    if (commChannel.safeParse(action.event.source).success || ['chat', 'watch'].includes(action.event.source) || !published(id, action.version) || db.runs.find(action.runId)) return false;
    if (action.operation === 'retry') {
      if (db.runs.mode === 'replay' && !recordedIssueMatches(action.event, id)) return false;
      const prior = db.runs.get(action.priorId!);
      return !!matches(prior, id, action) && prior.status === action.priorStatus;
    }
    return catalog.get(id).published?.graph.project === action.event.project;
  }
  function applied({ action, workflowId }: CommandContent) {
    if (action.kind !== 'execution') return false;
    const run = db.runs.find(action.runId);
    return !!run && !!matches(run, workflowId, action) &&
      (action.operation === 'stop' ? run.status === 'cancelled' : run.retryOf === action.priorId);
  }
  function execute(command: CommandContent) {
    const { action, workflowId: id } = command;
    if (command.role === 'rule' || action.kind !== 'execution' || !current(command)) throw new Error('Stale operation');
    if (action.operation === 'stop') return queue.cancel(action.runId);
    const origin = { id: action.runId, retryOf: action.priorId, canStart: () =>
      command.role !== 'rule' && command.rights === db.publications.rights(id) && db.permissions.policy(command.role, command.tool) !== 'deny' &&
      published(id, action.version) };
    if (action.version) deploy.enqueue(id, action.version, action.event, action.priority, origin);
    else queue.enqueue(id, action.event, action.priority, undefined, origin);
  }
  commands.register('execution', { current, execute, applied,
    available: ({ action, workflowId }) => action.kind === 'execution' &&
      (action.operation === 'stop' || (action.version ?
        !['offline', 'applying'].includes(deploy.state(workflowId)) : builtinReady())),
  });

  function propose(id: string, raw: ExecutionAction, ctx: ToolContext) {
    const action = executionAction.parse(raw);
    if (ctx.subject.runId || (ctx.subject.workflowId && ctx.subject.workflowId !== id)) throw new Error('Outside thread scope');
    const command = commandContent.parse({
      requester: ctx.subject.threadId, role: ctx.subject.role, tool: tool[action.operation], workflowId: id,
      action, current: action.version ? db.graphs.applied(id) : null,
      changes: [consequence[action.operation]], rights: db.publications.rights(id),
      ...(ctx.subject.conversation && { conversation: ctx.subject.conversation }),
    });
    ctx.check();
    if (ctx.decision === 'ask') return commands.request(command, ctx);
    execute(command);
    return { runId: action.runId };
  }
  add('workflow_run', 'Запуск проверенной версии с указанным заголовком входного события', ({ id, version, input, priority }, ctx) => {
    const source = catalog.get(id).published;
    if (!source || source.graph.trigger.kind === 'message' || !sameRevision(version, source)) throw new Error('Missing version');
    const title = input?.title ?? source.graph.name;
    if (redactor.text(title) !== title) throw new Error('Unsafe title');
    const runId = randomUUID();
    return propose(id, { operation: 'start', kind: 'execution', runId, version, priority: priority ?? 0,
      event: { source: 'manual', project: source.graph.project, time: new Date().toISOString(), key: runId, title } }, ctx);
  }, true);
  add('execution_stop', 'Остановить выбранный активный прогон', ({ id }, ctx) => {
    const run = scoped(id, ctx);
    return propose(run.workflowId, { operation: 'stop', kind: 'execution', runId: id, version: run.version ?? null,
      priorStatus: run.status, priority: run.priority, event: run.event }, ctx);
  }, true);
  add('execution_retry', 'Повторить неудачный прогон с новыми разрешениями', ({ id }, ctx) => {
    const run = scoped(id, ctx);
    if (commChannel.safeParse(run.event.source).success || ['chat', 'watch'].includes(run.event.source)) throw new Error('New trigger required');
    return propose(run.workflowId, { operation: 'retry', kind: 'execution', runId: randomUUID(), version: run.version ?? null,
      priorId: id, priorStatus: run.status, priority: run.priority, event: run.event }, ctx);
  }, true);
  return tools;
}
