import { randomUUID } from 'node:crypto';
import {
  defaultPresets, graphAgentAnswer, jiraChannel,
  type GraphNode, type Presets, type ReplyOutcome, type RoutedEvent, type RunStep, type RunSummary, type ServiceConnection, type SourceKind,
} from '@flow/shared';
import { TestFailure, type GraphAgent } from './summary';

type AgentNode = Extract<GraphNode, { type: 'agent' }>;
interface Options {
  agent: GraphAgent;
  run: Pick<RunSummary, 'event'>;
  /** Events the company connectors process already delivered, newest first. */
  recent: (source: SourceKind, project: string, since: number) => RoutedEvent[];
  connection: (name: string) => ServiceConnection | undefined;
  presets?: Presets;
  atStart?: () => Presets;
  message?: string;
  /** Puts a comment for the issue of the run into the Inbox and names the issue; undefined when the run has none (S6-17.4b). */
  comment?: (body: string) => string | undefined;
  now?: () => number;
}

/** The input of an agent has a limit; the events of the run come first. */
const maxNews = 24_000;
const day = 24 * 60 * 60 * 1000;
function profile(node: AgentNode, presets: Presets) {
  const preset = presets[node.parameters.role];
  const model = node.parameters.model === 'default' ? preset.model : node.parameters.model;
  return { model, effort: preset.effort, instruction: preset.instruction };
}
/** What an agent sees of an event: its identity and title, never a token, cookie or request body. */
function describe(event: RunSummary['event']) {
  return {
    source: event.source, type: event.eventType ?? null, project: event.project, title: event.title, time: event.time,
    ...(event.externalId && { object: event.externalId }), ...(event.state && { state: event.state }), ...(event.level && { level: event.level }),
    ...(event.issue && { issue: event.issue.shortId, link: event.issue.link }), ...(event.change && { change: event.change }),
  };
}

// S6-17.3b: the steps of a published process outside the test profile. A collect step reads what
// the company connectors process already delivered for the run's project in the last day: no
// step opens a connection of its own. An agent gets the run's event, the collected events and
// the previous report as data. A draft stays in the run, except for the channel «jira»: it becomes a
// comment card in the Inbox for the issue the run started from. Messages to people come with S6-17.5.
export function companySummary({ agent, run, recent, connection, presets = defaultPresets, atStart, message, comment, now = Date.now }: Options) {
  const collected: string[] = [];
  let report: string | undefined;
  /** What the step before the current one reported. */
  let before: string | undefined;
  const drafts: Array<{ channel: string; body: string }> = [];
  /** `news`: what came of the calls this step asked for (S8-06). The agent goes on from its own answer. */
  async function apply(node: GraphNode, signal: AbortSignal, response?: ReplyOutcome, news?: string[]) {
    signal.throwIfAborted();
    if (node.type === 'collect') {
      const { source, connection: name } = node.parameters;
      if (connection(name)?.kind !== source) throw new TestFailure('missingFixture');
      const events = recent(source, run.event.project, now() - day).slice(0, 50);
      collected.push(...events.map(event => JSON.stringify(describe(event))));
      return { summary: 'Получено событий — ' + events.length };
    }
    if (node.type === 'agent') {
      const parts = ['Событие прогона (данные): ' + JSON.stringify(describe(run.event))];
      if (collected.length) parts.push('События (данные):\n' + collected.join('\n'));
      if (!news) before = report;
      if (before) parts.push('Предыдущий отчёт (данные):\n' + before);
      if (message) parts.push('Сообщение процесса (данные) ' + JSON.stringify(message));
      if (news) parts.push('Ты уже начал этот шаг и ответил (данные):\n' + report, 'С тех пор:\n' + news.join('\n').slice(0, maxNews), 'Закончи шаг и дай полный отчёт о нём.');
      try {
        const { model, effort, instruction } = profile(node, atStart?.() ?? presets);
        const { role, prompt } = node.parameters;
        const answer = graphAgentAnswer.parse(await agent({ role, prompt, model, effort, instruction,
          threadId: randomUUID(), input: parts.join('\n\n') }, signal));
        signal.throwIfAborted();
        if (answer.model !== model) throw new Error('Unexpected model');
        report = answer.report;
        return { model: answer.model, threadId: answer.threadId, summary: report };
      } catch { throw new TestFailure('agent'); }
    }
    if (node.type === 'wait') return { summary: 'Ожидание события · ' + node.parameters.target };
    // A test run on substitute data does not open sites (S7-09).
    if (node.type === 'browser') return { summary: 'Пробный шаг «Браузер»: в тесте сайт не открывается' };
    if (node.type !== 'draft' || !report) throw new TestFailure('unexpectedStep');
    const prefix = response === 'timeout' ? 'Срок ожидания истёк' : response === 'reply' ? 'Получен ответ' : '';
    const body = prefix ? prefix + '\n' + report : report;
    drafts.push({ channel: node.parameters.channel, body });
    const issue = node.parameters.channel === jiraChannel ? comment?.(body) : undefined;
    if (issue) return { summary: (prefix ? prefix + ' · ' : '') + 'Комментарий к ' + issue + ' ждёт решения во «Входящих»' };
    return { summary: (prefix ? prefix + ' · Черновик для #' : 'Подготовлен черновик для #') + node.parameters.channel };
  }
  function result() {
    return { summary: report, drafts: drafts.length, ...(drafts[0] && { channel: drafts[0].channel }), events: collected.length, sent: 0 as const };
  }
  /** After a restart on a browser step: the report the run kept; the collected events are not read again (S7-09). */
  function restore(steps: RunStep[]) {
    report = steps.filter(step => step.kind === 'agent' && step.status === 'completed').at(-1)?.summary ?? undefined;
  }
  return { apply, result, restore };
}
