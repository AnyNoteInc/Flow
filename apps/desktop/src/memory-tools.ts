import { memoryToolInputs, withoutCode, type IndexedMemory } from '@flow/shared';
import { processScope } from './repositories';
import type { Storage } from '@flow/db';
import { visibleToTask } from '@flow/memory';
import { ToolRefusal, type ToolContext } from '@flow/mcp';
import type { ProcessMemories } from './process-memory';
import { authorizedStep } from './agent-scope';
import { toolCatalog } from './tool-catalog';

function excerpt(text: string, query: string) {
  if (text.length <= 240) return text;
  const term = query.match(/[\p{L}\p{N}]+/u)![0].toLowerCase();
  const position = text.toLowerCase().indexOf(term);
  const start = Math.max(0, Math.min(text.length - 236, position - 65));
  const fragment = text.slice(start, start + 236).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '');
  return (start ? '…' : '') + fragment + (start + fragment.length < text.length ? '…' : '');
}

export function memoryTools(home: string, db: Storage, memory: ProcessMemories) {
  const { add, tools } = toolCatalog(memoryToolInputs);
  function authorized(context: ToolContext) {
    const { subject } = context;
    context.check();
    const { run, graph, step } = authorizedStep(home, db, subject);
    const flow = memory.session();
    if (!subject.account || subject.account !== flow.owner || !flow.current() ||
        !memory.authorized(subject.session)) throw new ToolRefusal('denied');
    const repo = memory.repositoryOf(run.workflowId, graph.project);
    const task = { role: subject.role, repo: repo ?? undefined, workflow: run.workflowId, now: Date.now() };
    return { flow, task, run, graph, step, closed: repo === null };
  }
  add('memory_search', 'Найти проверенные заметки для текущего шага', ({ query, kind, limit = 5 }, ctx) => {
    const { flow, run, task } = authorized(ctx);
    const budget = flow.index.settings().budget;
    const items: { id: string; kind: IndexedMemory['entry']['scope']['kind']; fragment: string }[] = [];
    const used: { id: string; revision: string }[] = [];
    // A thread that may not see code (S6-13) gets its notes without code too, as in its starting context.
    const sealed = db.runs.mode !== 'replay' && !processScope(db, run.workflowId).code;
    for (const { entry, revision } of flow.library.list(query).items) {
      if (!visibleToTask(entry, task) || (kind && kind !== entry.scope.kind)) continue;
      const row = { id: entry.id, kind: entry.scope.kind, fragment: excerpt(sealed ? withoutCode(entry.text) : entry.text, query) };
      if (JSON.stringify([...items, row]).length > budget) continue;
      if (entry.source.external === 'yes') ctx.markExternal?.();
      items.push(row);
      used.push({ id: entry.id, revision });
      if (items.length >= limit) break;
    }
    ctx.check();
    if (used.length) flow.index.capture(used)(run.id, ctx.subject.threadId);
    return { items, count: items.length };
  });
  add('memory_propose', 'Предложить заметку на проверку во «Входящих»', ({ kind, category, text, reason }, ctx) => {
    const { flow, task, run, graph, step, closed } = authorized(ctx);
    const key = kind === 'agent' ? task.role : kind === 'repo' ? task.repo : task.workflow;
    // Depends on the settings of the process only, so it tells the agent nothing about existing notes.
    if (closed || !key) return { status: 'refused', reason: 'repository' };
    // A full queue must be indistinguishable even on the request immediately
    // after a duplicate. The local audit records the capacity failure.
    if (!flow.index.inbox.hasCapacity(ctx.subject.threadId)) return { status: 'received' };
    const external = ctx.external || !['manual', 'schedule'].includes(run.event.source) ||
      graph.nodes.some(node => ['collect', 'wait'].includes(node.type)) ? 'yes' : 'unknown';
    ctx.check();
    flow.propose({
      scope: { kind, key }, by: task.role, category, text,
      source: { kind: 'step', id: run.id, step: step.id, repo: task.repo, internal: false, external },
    }, reason);
    // A duplicate can be an expired, rejected, or differently scoped note.
    // Do not turn a proposal into an existence probe for the agent.
    return { status: 'received' };
  }, true);
  return tools;
}
