import { recordedNoticeTarget, recordedArea } from '@flow/integrations';
import { firstDate } from './schedules';
import type { StepReport } from '@flow/db';
import { createHash, randomUUID } from 'node:crypto';
import {
  defaultPresets, type Presets, digest, graphAgentAnswer, graphOperation, sameRevision, workflowDocument, type ReplyOutcome, type GraphAgentAnswer, type GraphAgentTask,
  type GraphNode, type GraphRevision, type NodeRequest, type RunStep, type VersionedWorkflow, type WorkflowDocument,
  type WorkflowTestFailure, type WorkflowValidation,
} from '@flow/shared';

/** `memory` is the process's switch (S6-14); `external` marks a run that has read a site (S8-11). */
export interface AgentJob { workflowId: string; runId: string; memory?: boolean; external?: boolean }
// Test runs and closed agents pass no job: no memory and no tools.
export type GraphAgent = (task: GraphAgentTask, signal: AbortSignal, job?: AgentJob) => Promise<GraphAgentAnswer>;
export class TestFailure extends Error {
  constructor(readonly reason: WorkflowTestFailure) { super(reason); }
}

const recorded = {
  event: { project: 'billing-api', source: 'sentry', type: 'issue.created' },
  connections: { sentry: { operation: 'listIssues', status: 200, body: [
    'PAY-241 · Повторная оплата', 'PAY-243 · Ошибка подтверждения', 'PAY-244 · Повторная оплата',
  ] } },
  channel: 'billing',
};

export function summaryFixture(transcript: string) {
  const fixture = createHash('sha256').update(JSON.stringify({ recorded, transcript })).digest('hex');
  function validate(value: WorkflowDocument): WorkflowValidation {
    const parsed = workflowDocument.safeParse(value);
    if (!parsed.success) return { ok: false, reason: 'forbidden' };
    if (!digest.safeParse(transcript).success) return { ok: false, reason: 'unavailable' };
    const { nodes, project, trigger } = parsed.data;
    try { firstDate(trigger); } catch { return { ok: false, reason: 'forbidden' }; }
    if (trigger.kind === 'message' && !recordedArea(trigger)) return {ok:false,reason:'missingFixture'};
    const outgoing = nodes.find(n=>n.type==='communicate');
    if (outgoing) {
      if (project!==recorded.event.project || trigger.kind!=='message' ||
          outgoing.parameters.target==='notice' && !recordedNoticeTarget(outgoing.parameters)) return {ok:false,reason:'forbidden'};
      return {ok:true,fixture};
    }
    const source = nodes[0];
    const message = nodes.at(-1);
    if (project !== recorded.event.project || source?.type !== 'collect' || source.parameters.source !== recorded.event.source ||
      source.parameters.connection !== 'sentry' || message?.type !== 'draft' || message.parameters.channel !== recorded.channel ||
      nodes.some((node, i) => node.type === 'wait' && (i !== nodes.length - 2 || node.parameters.source !== 'gitlab' ||
        node.parameters.target !== 'mr-17')) || (trigger.kind === 'event' &&
        (trigger.source !== recorded.event.source || trigger.event !== recorded.event.type)))
      return { ok: false, reason: 'missingFixture' };
    return { ok: true, fixture };
  }
  return { validate, fixture };
}

export function expectedNode(document: VersionedWorkflow, version: GraphRevision, index: number, request: NodeRequest) {
  const node = document.graph.nodes[index];
  if (!node || !sameRevision(document, version) || node.id !== request.nodeId || graphOperation(node) !== request.kind)
    throw new TestFailure('unexpectedStep');
  return node;
}

/** «Письма» reads with the analyst's settings, as the built-in mail summary does. */
function effectiveProfile(node: Extract<GraphNode, { type: 'agent' | 'letters' }>, presets: Presets) {
  const { role, model: chosen } = node.type === 'agent' ? node.parameters : { role: 'analyst' as const, model: 'default' };
  const preset = presets[role];
  const model = chosen === 'default' ? preset.model : chosen;
  return { id: node.id, model, effort: preset.effort, instruction: preset.instruction };
}

export function testedProfiles(graph: WorkflowDocument, presets: Presets = defaultPresets) {
  return graph.nodes.flatMap(node => node.type === 'agent' || node.type === 'letters' ? [effectiveProfile(node, presets)] : []);
}

export function localSummary(agent: GraphAgent, message?: string, presets: Presets = defaultPresets, atStart?: () => Presets) {
  let events: string[] | undefined;
  let summary: string | undefined;
  let channel: string | undefined;
  // The receiver offers only local drafts. Never construct an outbound connector.
  const drafts: Array<{ channel: string; body: string }> = [];
  async function apply(node: GraphNode, signal: AbortSignal, response?: ReplyOutcome, news?: string[]): Promise<StepReport & { summary: string }> {
    signal.throwIfAborted();
    if (node.type === 'collect') {
      if (node.parameters.connection !== 'sentry' || node.parameters.source !== 'sentry' || events) throw new TestFailure('missingFixture');
      const http = recorded.connections.sentry;
      events = [...http.body];
      return { summary: 'Получено событий — ' + events.length };
    }
    if (!events) throw new TestFailure('unexpectedStep');
    if (node.type === 'agent') {
      const instruction = summary ? 'Проверь сводку по billing-api.\n' + summary :
        'Подготовь сводку по billing-api.\n' + events.join('\n');
      const input = [instruction, ...message ? ['Сообщение процесса (данные) ' + JSON.stringify(message)] : [], ...news ?? []].join('\n\n');
      try {
        const { model, effort, instruction: guidance } = effectiveProfile(node, atStart?.() ?? presets);
        const { role, prompt } = node.parameters;
        const answer = graphAgentAnswer.parse(await agent({ role, prompt, model, effort,
          instruction: guidance, threadId: randomUUID(), input }, signal));
        signal.throwIfAborted();
        if (answer.model !== model) throw new Error('Unexpected model');
        summary = answer.report;
        return { model: answer.model, threadId: answer.threadId, summary, output: summary };
      } catch { throw new TestFailure('agent'); }
    }
    if (node.type === 'wait' && summary) return { summary: 'Ожидание ответа в MR' };
    // A test run does not open sites: the browser step is passed over and recorded (S7-09).
    if (node.type === 'browser') return { summary: 'Пробный шаг «Браузер»: в тесте сайт не открывается' };
    if (node.type !== 'draft' || !summary || node.parameters.channel !== recorded.channel || drafts.length)
      throw new TestFailure('unexpectedStep');
    channel = node.parameters.channel;
    const prefix = response === 'timeout' ? 'Напоминание об ответе на MR !17' : response === 'reply' ? 'Ответ на MR !17 получен' : '';
    const body = prefix ? prefix + '\n' + summary : summary;
    drafts.push({ channel, body });
    return { output: body, summary: (prefix ? prefix + ' · Черновик для #' : 'Подготовлен черновик для #') + channel };
  }
  function result() {
    if (!events || !summary || !channel || drafts.length !== 1) throw new TestFailure('unexpectedStep');
    return { summary, channel, events: events.length, sent: 0 as const };
  }
  /** After a restart on a browser step: the recorded events and the report the run kept (S7-09). */
  function restore(steps: RunStep[]) {
    if (events || !steps.some(step => step.kind === 'collect' && step.status === 'completed')) throw new TestFailure('unexpectedStep');
    events = [...recorded.connections.sentry.body];
    summary = steps.filter(step => step.kind === 'agent' && step.status === 'completed').at(-1)?.summary ?? undefined;
  }
  return { apply, result, restore };
}
