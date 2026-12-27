import type { Storage } from '@flow/db';
import type { ToolContext } from '@flow/mcp';
import { graphDigest } from '@flow/config';
import {
  describeGraphChanges, sameRevision, type CommandCard, type CommandContent, type CommandDecision, type InternalTool,
  type VersionedWorkflow, type WorkflowDocument, type GraphRevision, type WorkflowTestTarget,
} from '@flow/shared';
import type { Decision } from './computer-access';
import type { WorkflowCatalog } from './workflow-catalog';

export interface CommandHandler {
  available?: (command: CommandContent) => boolean;
  current: (command: CommandContent) => boolean;
  applied: (command: CommandContent) => boolean;
  execute: (command: CommandContent) => void;
}

export function commandReview(db: Storage, catalog: WorkflowCatalog, changed: (item: CommandCard) => void,
  saved: (draft: VersionedWorkflow) => void, accept?: (thread: string, target: WorkflowTestTarget) => void,
  /** Tells the session of the chat that asked what became of its card. */
  decided?: (conversation: string, decision: Decision) => void) {
  const handlers = new Map<string, CommandHandler>();
  function told(item: CommandCard) {
    changed(item);
    const news = item.command.conversation && commandNews(item);
    if (news) decided?.(item.command.conversation!, news);
  }
  function valid(command: CommandContent) {
    const { action, workflowId } = command;
    if (action.kind !== 'draft') {
      try { return command.rights === db.publications.rights(workflowId) && handlers.get(action.kind)?.current(command) === true; }
      catch { return false; }
    }
    let record;
    try { record = catalog.get(workflowId); } catch { return false; }
    return action.kind === 'draft' && !catalog.removed(action.graph) && (command.tool !== 'workflow_triggers' ||
      action.bindings === db.publications.bindings(workflowId)) && action.graph.id === workflowId && sameRevision(action.expected, record.draft) &&
      sameRevision(command.current, record.applied) && command.current?.status === record.applied?.status &&
      !record.conflict && !record.damagedDraft && record.applied?.status !== 'archived' &&
      command.rights === db.publications.rights(workflowId);
  }
  function retry(id: string) {
    const card = db.commands.confirmed(id);
    const { command } = card;
    const { action } = command;
    let updated = card;
    try {
      if (action.kind !== 'draft') {
        const handler = handlers.get(action.kind);
        if (!handler) throw new Error('Unavailable');
        if (!handler.applied(command)) {
          if (handler.available && !handler.available(command)) return card;
          if (valid(command)) handler.execute(command);
        }
        updated = db.commands.finish(id, handler.applied(command) ? 'approved' : 'expired');
        told(updated);
        return updated;
      }
      let latest;
      try { latest = catalog.get(command.workflowId).draft; }
      catch {
        updated = db.commands.finish(id, 'expired');
        told(updated);
        return updated;
      }
      if (latest?.digest !== graphDigest(action.graph)) {
        if (!valid(command)) {
          updated = db.commands.finish(id, 'expired');
          told(updated);
          return updated;
        }
        saved(catalog.save({ graph: action.graph, expected: action.expected },
          { by: 'thread', origin: command.requester, tool: command.tool }));
      }
      updated = db.commands.finish(id, 'approved');
      if (command.role === 'chat' && accept) {
        const current = catalog.get(command.workflowId).draft;
        if (current && current.digest === graphDigest(action.graph) &&
            db.graphs.author(command.workflowId, current.revision).origin === command.requester) {
          accept(command.requester, { id: command.workflowId, version: { revision: current.revision, digest: current.digest } });
        }
      }
    } catch { /* Leave the verified intent retryable. Never fabricate a second approval. */ }
    told(updated);
    return updated;
  }
  return {
    retry,
    register(kind: Exclude<CommandContent['action']['kind'], 'draft'>, handler: CommandHandler) {
      if (handlers.has(kind)) throw new Error('Duplicate handler');
      handlers.set(kind, handler);
    },
    recover(kind: CommandContent['action']['kind'] = 'draft') {
      for (const item of db.commands.recovering()) if (item.command.action.kind === kind) retry(item.id);
    },
    request(content: CommandContent, ctx: ToolContext) {
      if (content.requester !== ctx.subject.threadId || content.role !== ctx.subject.role || ctx.decision !== 'ask' ||
          !valid(content)) throw new Error('Invalid request');
      ctx.check();
      const item = db.commands.create(content);
      changed(item);
      return { cardId: item.id };
    },
    draft(tool: InternalTool, graph: WorkflowDocument, expected: GraphRevision | null, context: ToolContext) {
      const current = catalog.get(graph.id);
      if (current.conflict || current.damagedDraft || !sameRevision(current.draft, expected) || current.applied?.status === 'archived')
        throw new Error('Stale draft');
      if (context.subject.runId) {
        const run = db.runs.get(context.subject.runId);
        if (run.status !== 'running' || run.workflowId !== graph.id || current.applied?.status !== 'active' ||
            !sameRevision(run.version, current.applied)) throw new Error('Unrelated workflow revision');
      }
      context.check();
      const item = db.commands.create({
        workflowId: graph.id, tool, requester: context.subject.threadId, role: context.subject.role,
        ...(context.subject.conversation && { conversation: context.subject.conversation }),
        action: { kind: 'draft', graph, expected, ...(tool === 'workflow_triggers' && { bindings: db.publications.bindings(graph.id) }) }, current: current.applied,
        changes: describeGraphChanges(current.draft?.graph, graph), rights: db.publications.rights(graph.id),
      });
      changed(item);
      return { cardId: item.id };
    },
    decide(input: CommandDecision) {
      const { command } = db.commands.get(input.id);
      const item = db.commands.decide(input, valid(command));
      if (item.status === 'applying') return retry(item.id);
      told(item);
      return item;
    },
  };
}
export type CommandReview = ReturnType<typeof commandReview>;

const operations = { start: 'Запуск процесса', stop: 'Остановка прогона', retry: 'Повтор прогона' };
/** What the agent and the person hear about a card on a process. Nothing while it is still being applied. */
export function commandNews({ id, status, command: { action, workflowId, tool } }: CommandCard): Decision | undefined {
  const name = action.kind === 'draft' ? '«' + action.graph.name + '»' : '«' + action.event.title + '»';
  const what = action.kind === 'execution' ? operations[action.operation] : 'Правка черновика';
  const about = JSON.stringify({ cardId: id, tool, workflowId, ...(action.kind === 'execution' && { runId: action.runId }) });
  switch (status) {
    case 'approved': return { go: true, text: 'Человек разрешил карточку ' + id + ', действие выполнено: ' + about + '. Не повторяй его.',
      shown: 'Разрешено: ' + what.toLowerCase() + ' ' + name + '.' };
    case 'rejected': return { text: 'Человек отклонил карточку ' + id + '. Не делай того, что в ней.', shown: 'Отклонено: ' + what.toLowerCase() + ' ' + name + '.' };
    case 'expired': return { notice: true, text: 'Карточка ' + id + ' больше не действует: процесс или права изменились. Действие не выполнено.',
      shown: 'Карточка больше не действует: ' + what.toLowerCase() + ' ' + name + '. Процесс или права изменились.' };
    case 'pending': case 'applying': return undefined;
  }
}
