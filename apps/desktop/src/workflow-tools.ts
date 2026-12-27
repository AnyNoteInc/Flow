import { firstDate } from './schedules';
import { toolCatalog } from './tool-catalog';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { GraphInspection } from '@flow/engine';
import type { ToolCatalog, ToolContext } from '@flow/mcp';
import {
  withTrigger, describeGraphChanges, observedWait, patchGraph, sameRevision, workflowToolInputs, type GraphRevision,
  type VersionedWorkflow, type WorkflowActor, type WorkflowDocument, type WorkflowTool, type WorkflowSummary,
  type WorkflowTestInput, type WorkflowTestResult,
} from '@flow/shared';
import type { WorkflowCatalog } from './workflow-catalog';
import type { WorkflowTests } from './workflow-tests';
import type { PublicationService } from './publication';
import type { CommandReview } from './command-review';

interface Options {
  catalog: WorkflowCatalog;
  list: () => WorkflowSummary[];
  inspect: GraphInspection;
  tests: Pick<WorkflowTests, 'validate' | 'cancel'>;
  test: (input: WorkflowTestInput, check?: () => void) => Promise<WorkflowTestResult>;
  saved: (value: VersionedWorkflow) => void;
  request: PublicationService['request'];
  commands: CommandReview;
}

const places = (graph?: WorkflowDocument) => graph?.nodes.flatMap(node => node.type === 'wait' && observedWait(node.parameters) &&
  ['path', 'repository', 'app'].includes(node.parameters.subject.kind) ? [node.parameters.subject] : []) ?? [];

export function workflowTools(options: Options): ToolCatalog {
  const { tools, add } = toolCatalog(workflowToolInputs);
  const { catalog, inspect, tests } = options;

  function author(tool: WorkflowTool, ctx: ToolContext): WorkflowActor {
    return { by: 'thread', tool, origin: ctx.subject.threadId };
  }
  function save(tool: WorkflowTool, ctx: ToolContext, graph: WorkflowDocument, expected: GraphRevision | null) {
    ctx.check();
    // Before a card is made: a person must not be asked to approve what cannot be saved.
    if (catalog.removed(graph)) throw new Error('Removed steps');
    // A file, a repository and a program are chosen by the person in the form, which also gives them their names. An agent
    // may keep what the draft has, and neither carry it to another process nor call it something else (S8-15).
    const kept = expected ? places(catalog.get(graph.id).draft?.graph) : [];
    if (tool !== 'workflow_restore' && places(graph).some(place => !kept.some(item => isDeepStrictEqual(item, place)))) throw new Error('Chosen by the person only');
    firstDate(graph.trigger);
    if (ctx.decision === 'ask') return options.commands.draft(tool, graph, expected, ctx);
    const value = catalog.save({ graph, expected }, author(tool, ctx));
    options.saved(value);
    return { id: graph.id, revision: value.revision, digest: value.digest };
  }
  add('workflow_list', 'Локальные процессы и их состояние', () => ({ items: options.list().slice(0, 100) }));
  add('workflow_get', 'Получить текущую или сохранённую версию процесса', ({ id, revision }) => {
    if (revision) return catalog.version(id, revision);
    const record = catalog.get(id);
    const current = record.draft ?? record.published;
    if (!current) throw new Error('Missing graph');
    return { ...current, applied: record.applied, conflict: record.conflict };
  });
  add('workflow_history', 'Показать автора, время и изменения версий', ({ id }) => ({ items: catalog.get(id).changes }));
  add('workflow_diff', 'Сравнить две версии, в том числе порядок и параметры', async ({ id, from, to }, ctx) => {
    const first = catalog.version(id, from).graph;
    const second = catalog.version(id, to).graph;
    const engine = await inspect.compare(first, second, ctx.signal);
    return { changes: describeGraphChanges(first, second), engine, limited: !engine };
  });
  add('node_search', 'Найти узел в разрешённом каталоге', ({ query }, ctx) => inspect.search(query, ctx.signal));
  add('node_describe', 'Показать назначение и пример узла', ({ id }, ctx) => inspect.describe(id, ctx.signal));
  add('workflow_create', 'Создать черновик без активации', ({ graph }, ctx) => {
    const record = catalog.get(graph.id);
    if (record.changes.length || record.published || record.conflict || graph.trigger.kind !== 'manual') throw new Error('Unsafe creation');
    return save('workflow_create', ctx, graph, null);
  }, true);
  add('workflow_update', 'Применить пакет изменений к ревизии черновика', (input, ctx) => {
    const { draft } = catalog.get(input.id);
    if (!draft || !sameRevision(draft, input.expected)) throw new Error('Stale draft');
    return save('workflow_update', ctx, patchGraph(draft.graph, input), input.expected);
  }, true);
  add('workflow_triggers', 'Изменить способ запуска в черновике. Для активации потребуется публикация', ({ id, version, trigger }, ctx) => {
    const draft = catalog.get(id).draft;
    if (!draft || !sameRevision(draft, version)) throw new Error('Stale trigger');
    return save('workflow_triggers', ctx, withTrigger(draft.graph,trigger), version);
  }, true);
  add('workflow_validate', 'Проверить схему без сохранения', async ({ graph }, ctx) => {
    const validation = tests.validate(graph);
    if (!validation.ok) return validation;
    const engine = await inspect.validate(graph, ctx.signal);
    return engine === false ? { ok: false, reason: 'forbidden' } : { ...validation, limited: engine === null };
  });
  add('workflow_restore', 'Восстановить сохранённую версию как новый черновик', ({ id, revision, expected }, ctx) => {
    return save('workflow_restore', ctx, catalog.version(id, revision).graph, expected);
  }, true);
  add('workflow_test', 'Проверить версию: агенты отвечают по-настоящему, почта и сайты не открываются, наружу ничего не уходит', async (target, ctx) => {
    const testId = randomUUID();
    const cancel = () => tests.cancel(testId);
    ctx.signal.addEventListener('abort', cancel, { once: true });
    try {
      ctx.check();
      const report = await options.test({ ...target, testId }, ctx.check);
      if (!report.ok) throw new Error('Test failed');
      return { report };
    } finally { ctx.signal.removeEventListener('abort', cancel); }
  });
  for (const [name, action, description] of [
    ['workflow_publish', 'publish', 'Запросить одобрение публикации версии'],
    ['workflow_unpublish', 'unpublish', 'Запросить снятие процесса с публикации'],
    ['workflow_archive', 'archive', 'Запросить архивирование процесса'],
  ] as const) {
    add(name, description, (target, ctx) => {
      ctx.check();
      return { cardId: options.request({ ...target, action }, author(name, ctx)).id };
    }, true);
  }
  return tools;
}
