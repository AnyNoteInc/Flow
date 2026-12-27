import type { z } from 'zod';
import { scheduleTrigger } from './schedules.ts';
import { stepCatalog, triggerCatalog } from './step-catalog.ts';
import { connectSteps, instructionIssue, mailSource, removedStep, removedTrigger, unseenTexts, workflowDocument, type GraphNode, type WorkflowDocument } from './workflows.ts';

export type StepType = GraphNode['type'];
/** What the palette offers. The other types stay readable in old processes and are never added again. */
export const offeredSteps = ['letters', 'agent', 'browser', 'wait', 'draft'] as const satisfies readonly StepType[];
export type OfferedStep = typeof offeredSteps[number];
/** A reason the graph cannot be saved. Without `node` it is about the whole process: its order, name, project or start. */
export interface GraphIssue { node?: string; field: string; text: string }
type Setting = Pick<WorkflowDocument, 'deployment' | 'trigger'>;

const gap = 250;
const within = (value: number) => Math.max(-20_000, Math.min(20_000, Math.round(value)));
const beside = ([x, y]: GraphNode['position']): GraphNode['position'] => [within(x + gap), y];

/** Links are keyed by the block's name, so every change of order or name rebuilds them. */
export function relink(graph: WorkflowDocument, nodes: GraphNode[]): WorkflowDocument {
  return { ...graph, nodes, connections: connectSteps(nodes) };
}

const talking = 'Каналов связи больше нет. Сначала уберите блоки связи.';
/** Why a process with «Письма» cannot start this way; undefined when the start suits its blocks. */
export function triggerIssue(nodes: Pick<GraphNode, 'type'>[], trigger: Pick<WorkflowDocument['trigger'], 'kind'>): string | undefined {
  if (nodes.some(node => node.type === 'letters') && !['manual', 'schedule'].includes(trigger.kind))
    return 'Процесс с блоком «Письма» запускается вручную или по расписанию.';
  if (trigger.kind !== 'message' && nodes.some(node => node.type === 'communicate' || node.type === 'awaitReply'))
    return talking;
}
/** Why this order is refused, in the editor's words. It repeats workflowDocument. */
export function orderIssue(graph: Pick<Setting, 'deployment'>, nodes: Pick<GraphNode, 'type'>[]): string | undefined {
  const count = (type: StepType) => nodes.filter(node => node.type === type).length;
  if (nodes.length > 24) return 'В процессе может быть не больше 24 блоков.';
  if (!count('agent')) return 'Нужен хотя бы один агент Codex.';
  if (count('communicate') || count('awaitReply')) {
    return ['agent,communicate', 'agent,communicate,awaitReply,draft'].includes(nodes.map(node => node.type).join())
      ? undefined : talking;
  }
  if (count('letters')) {
    if (count('letters') > 1) return 'В процессе может быть один блок «Письма».';
    if (graph.deployment === 'team') return '«Письма» работают только на этом компьютере.';
    if (count('browser')) return '«Письма» и «Браузер» не работают в одном процессе: письма не должны попасть на сайт.';
    if (nodes.some(node => !['letters', 'agent', 'draft'].includes(node.type))) return 'С «Письмами» работают только агенты и «Результат».';
    if (nodes[0]!.type !== 'letters') return '«Письма» могут быть только первым блоком.';
  }
  if (count('collect') > 1) return 'В процессе может быть один «Сбор событий».';
  if (count('draft') > 1) return 'В процессе может быть один «Результат».';
  if (count('wait') > 1) return 'В процессе может быть одно «Ожидание».';
  if (count('browser') > 1) return 'В процессе может быть один «Браузер».';
  if (count('browser') && graph.deployment === 'team') return '«Браузер» работает только на этом компьютере.';
  for (const [i, { type }] of nodes.entries()) {
    const next = nodes[i + 1]?.type;
    if (type === 'collect' && i) return '«Сбор событий» может быть только первым.';
    if (type === 'draft' && next) return '«Результат» может быть только последним.';
    if (type === 'approval' && graph.deployment !== 'team') return '«Одобрение» есть только у процессов сервера команды.';
    if (type === 'approval' && nodes[i - 1]?.type !== 'agent') return '«Одобрение» ставится сразу после агента.';
  }
}

/** The blocks after which a new one of this type may stand; null is the very beginning. */
export function places(graph: WorkflowDocument, type: StepType): (string | null)[] {
  if (triggerIssue([{ type }], graph.trigger)) return [];
  return [null, ...graph.nodes.map(node => node.id)].filter((_, at) => !orderIssue(graph, graph.nodes.toSpliced(at, 0, { type } as GraphNode)));
}
/** The allowed place nearest to a point of the canvas; undefined when the block fits nowhere. */
export function placeAt(graph: WorkflowDocument, type: StepType, at: { x: number; y: number }): string | null | undefined {
  const far = (after: string | null) => {
    const [x, y] = (graph.nodes.find(node => node.id === after) ?? graph.nodes[0]!).position;
    return Math.hypot(at.x - x - (after === null ? -gap : gap) / 2, at.y - y);
  };
  return places(graph, type).toSorted((a, b) => far(a) - far(b))[0];
}
/** The reason a palette entry is disabled; undefined when the block fits somewhere. */
export function whyNot(graph: WorkflowDocument, type: StepType): string | undefined {
  if (places(graph, type).length) return;
  const at = type === 'collect' || type === 'letters' ? 0 : graph.nodes.length;
  return triggerIssue([{ type }], graph.trigger) ?? orderIssue(graph, graph.nodes.toSpliced(at, 0, { type } as GraphNode));
}

export function insertStep(graph: WorkflowDocument, step: GraphNode, after: string | null): WorkflowDocument {
  const at = after === null ? 0 : graph.nodes.findIndex(node => node.id === after) + 1;
  if (after !== null && !at) throw new Error('Unknown block');
  const next = graph.nodes[at], previous = graph.nodes[at - 1];
  const position = next?.position ?? (previous ? beside(previous.position) : step.position);
  const later = graph.nodes.slice(at).map(node => ({ ...node, position: beside(node.position) }));
  return relink(graph, [...graph.nodes.slice(0, at), { ...step, position }, ...later]);
}
/** The block takes its new place in the order; the places on the canvas stay. */
export function moveStep(graph: WorkflowDocument, id: string, after: string | null): WorkflowDocument {
  const step = graph.nodes.find(node => node.id === id);
  const rest = graph.nodes.filter(node => node.id !== id);
  const at = after === null ? 0 : rest.findIndex(node => node.id === after) + 1;
  if (!step || (after !== null && !at)) return graph;
  return relink(graph, rest.toSpliced(at, 0, step).map((node, i) => ({ ...node, position: graph.nodes[i]!.position })));
}
export function removeStep(graph: WorkflowDocument, id: string): WorkflowDocument {
  const at = graph.nodes.findIndex(node => node.id === id);
  if (at < 0) return graph;
  // A reminder exists only with its wait, an approval only after its agent.
  const pair = graph.nodes[at]!.type === 'awaitReply' || graph.nodes[at + 1]?.type === 'approval';
  const rest = graph.nodes.toSpliced(at, pair ? 2 : 1);
  // The chain closes up, so a block added and removed again leaves everything where it was.
  const hole = Math.max(0, (rest[at]?.position[0] ?? 0) - graph.nodes[at]!.position[0]);
  return relink(graph, rest.map((node, i) => i < at ? node : { ...node, position: [node.position[0] - hole, node.position[1]] }));
}
/** Also a rename: the links follow the new name. */
export function replaceStep(graph: WorkflowDocument, step: GraphNode): WorkflowDocument {
  return relink(graph, graph.nodes.map(node => node.id === step.id ? step : node));
}

/** The word itself or with the first free number. The id and the name are counted apart: a renamed block keeps its id. */
function free(graph: WorkflowDocument, key: 'id' | 'name', word: string) {
  const taken = new Set(graph.nodes.map(node => node[key]));
  let value = word;
  for (let n = 2; taken.has(value); n++) value = word + (key === 'id' ? '-' : ' ') + n;
  return value;
}
/** A new block may be unfinished: empty fields are for the person to fill, and graphIssues names them. */
export function newStep(graph: WorkflowDocument, type: OfferedStep): GraphNode {
  const title = { letters: 'Письма', agent: 'Агент', browser: 'Браузер', wait: 'Ожидание', draft: 'Результат' }[type];
  const common = { id: free(graph, 'id', type), name: free(graph, 'name', title), position: [0, 0] as GraphNode['position'] };
  switch (type) {
    case 'letters': return { ...common, type, parameters: { source: 'apple', since: 'run' } };
    case 'agent': return { ...common, type, parameters: { role: 'analyst', model: 'default', prompt: '' } };
    case 'browser': return { ...common, type, parameters: { url: '', task: '', signin: 'saved' } };
    case 'wait': return { ...common, type, parameters: { subject: { kind: 'page', url: '', login: false }, rule: { kind: 'changed' }, everyMinutes: 15, timeoutMinutes: 1440 } };
    case 'draft': return { ...common, type, parameters: { channel: 'run' } };
  }
}
/** The same settings in a new block right after this one, or the reason there can be only one of its kind. */
export function duplicateStep(graph: WorkflowDocument, id: string): { graph: WorkflowDocument; id: string } | { refused: string } {
  const source = graph.nodes.find(node => node.id === id)!;
  const refused = orderIssue(graph, graph.nodes.flatMap(node => node === source ? [node, node] : [node]));
  if (refused) return { refused };
  const base = source.name.replace(/ \d+$/, '').slice(0, 95).trim();
  const step = { ...structuredClone(source), id: free(graph, 'id', source.type), name: free(graph, 'name', base) };
  return { graph: insertStep(graph, step, id), id: step.id };
}

/** The saved copy: spaces around the texts go, what the person is typing stays as it is on the screen. */
export function cleanGraph(graph: WorkflowDocument): WorkflowDocument {
  const nodes = graph.nodes.map(node => {
    const parameters = Object.fromEntries(Object.entries(node.parameters).map(([key, value]) => [key, typeof value === 'string' ? value.trim() : value]));
    return { ...node, name: node.name.trim(), parameters } as GraphNode;
  });
  return relink({ ...graph, name: graph.name.trim(), project: graph.project.trim() }, nodes);
}

const fieldTexts: Record<string, string> = {
  model: 'Выберите модель.', channel: 'Выберите, куда положить результат.',
  url: 'Нужен адрес целиком, например https://portal.example.ru/.',
  project: 'Строчные латинские буквы, цифры, дефис и подчёркивание.',
  cron: 'Проверьте пять полей cron.', timeZone: 'Выберите часовой пояс.',
  servers: 'Выберите от одного до восьми серверов.',
  timeoutMinutes: 'Введите срок от 1 до 525 600 минут.', parameters: 'Условие не подходит тому, за чем следит блок.',
  text: 'Допишите условие.', panel: 'Выберите график на доске.',
};
function fieldText(field: string, value: unknown) {
  const free = typeof value === 'string' && ['name', 'prompt', 'task'].includes(field) &&
    instructionIssue(value, field === 'name' ? 100 : 2000, field !== 'name');
  const board = field === 'parameters' && (value as { subject?: { kind?: string; panel?: number } } | undefined)?.subject;
  if (board && board.kind === 'grafana' && !board.panel) return fieldTexts.panel!;
  return free || fieldTexts[field] || 'Проверьте это поле.';
}
/** A value of several forms («Ожидание») is judged by the form it is closest to, so that the mark stands at the field. */
function nearest(issue: z.core.$ZodIssue): { path: PropertyKey[] } {
  const inner = issue.code === 'invalid_union' ? issue.errors.toSorted((a, b) => a.length - b.length)[0]?.[0] : undefined;
  return inner ? { path: [...issue.path, ...nearest(inner).path] } : issue;
}
/** Every reason the graph cannot be saved, tied to a block and a field, for the marks on the canvas and in the panel. `live`: the released app. */
export function graphIssues(draft: WorkflowDocument, live: boolean): GraphIssue[] {
  const graph = cleanGraph(draft);
  const issues: GraphIssue[] = [];
  const add = (issue: GraphIssue) => {
    if (!issues.some(item => item.node === issue.node && item.field === issue.field)) issues.push(issue);
  };
  const order = orderIssue(graph, graph.nodes), start = triggerIssue(graph.nodes, graph.trigger);
  if (order) add({ field: 'order', text: order });
  if (start) add({ field: 'trigger', text: start });
  // What «Поток» no longer has opens and explains itself, and nothing saves it (S8-03, S8-04).
  if (removedTrigger(graph.trigger, live)) add({ field: 'trigger', text: triggerCatalog[graph.trigger.kind].retired! });
  for (const node of graph.nodes) {
    if (removedStep(node, live)) add({ node: node.id, field: 'type', text: stepCatalog[node.type].retired! });
    if (node.type === 'agent' && node.parameters.servers && mailSource(graph))
      add({ node: node.id, field: 'servers', text: 'В процессе с «Письмами» агент работает без серверов MCP.' });
  }
  for (const node of graph.nodes) if (graph.nodes.some(other => other !== node && other.name === node.name))
    add({ node: node.id, field: 'name', text: 'Такое название уже есть.' });
  if (graph.trigger.kind === 'schedule' && !scheduleTrigger.safeParse(graph.trigger).success) add({ field: 'cron', text: fieldTexts.cron! });
  // Before the schema: it also reads what an earlier release saved.
  unseenTexts(graph).forEach(add);
  const parsed = workflowDocument.safeParse(graph);
  if (!parsed.success) for (const { path } of parsed.error.issues.map(nearest)) {
    if (!path.length || path[0] === 'connections') continue; // the order and the names are named above
    const node = path[0] === 'nodes' && typeof path[1] === 'number' ? graph.nodes[path[1]] : undefined;
    const field = String(path.at(-1));
    add({ ...(node && { node: node.id }), field,
      text: fieldText(field, path.reduce<unknown>((value, key) => (value as Record<PropertyKey, unknown> | undefined)?.[key], graph)) });
  }
  if (!parsed.success && !issues.length) add({ field: 'order', text: 'Схему нельзя сохранить в таком виде.' });
  return issues;
}
