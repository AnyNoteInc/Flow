import type { StepReport } from '@flow/db';
import { randomUUID } from 'node:crypto';
import {
  defaultPresets, graphAgentAnswer, jiraChannel, observedWait, resultPlace, ruleText,
  type GraphNode, type ObservedFacts, type Presets, type ReplyOutcome, type RoutedEvent, type RunStep, type RunSummary, type ServiceConnection, type SourceKind,
} from '@flow/shared';
import { TestFailure, type GraphAgent } from './summary';

type AgentNode = Extract<GraphNode, { type: 'agent' }>;
type LettersNode = Extract<GraphNode, { type: 'letters' }>;
/** The mailbox of a process with «Письма» (S8-11). Without an owner the letters are made up for a check and nothing is hidden. */
export interface Letters {
  owner?: string;
  read: (node: LettersNode, signal: AbortSignal) => Promise<{ summary: string; text: string; model?: string; threadId?: string }>;
  /** Throws once the publication, the account or the mailbox no longer allows the run to go on. */
  check: (signal: AbortSignal) => void;
}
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
  /** What the run waited for and found (S8-10). */
  found?: () => { title: string; facts?: ObservedFacts } | undefined;
  letters?: Letters;
  /** Offers the result as a note and says what became of it; a check has none and writes nothing. */
  note?: (body: string) => string;
  now?: () => number;
}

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
    ...(event.issue && { issue: event.issue.shortId, link: event.issue.link }), ...(event.change && { change: event.change }), ...(event.facts && { facts: event.facts }),
  };
}

// S6-17.3b: the steps of a published process outside the test profile. A collect step reads what
// the company connectors process already delivered for the run's project in the last day: no
// step opens a connection of its own. An agent gets the run's event, the collected events, the letters, the previous
// report and the result of the browser step as data. The result stays in the run; it may also become a note for the
// memory, or for the channel «jira» a comment card in the Inbox for the issue the run started from.
// S8-11: with «Письма» every agent is closed, and the run keeps only a neutral line: the texts are the owner's.
export function companySummary({ agent, run, recent, connection, presets = defaultPresets, atStart, message, comment, found, letters, note, now = Date.now }: Options) {
  let observing = false, late = false;
  const collected: string[] = [];
  let mail: string | undefined;
  let report: string | undefined;
  let page: string | undefined;
  /** The later of the two: what «Результат» shows. */
  let latest: string | undefined;
  const drafts: Array<{ channel: string; body: string }> = [];
  const kept = (text: string, neutral: string) =>
    ({ summary: letters?.owner ? neutral : text, output: text, ...(letters?.owner && { owner: letters.owner }) });
  async function apply(node: GraphNode, signal: AbortSignal, response?: ReplyOutcome): Promise<StepReport & { summary: string }> {
    signal.throwIfAborted();
    letters?.check(signal);
    if (node.type === 'letters') {
      if (!letters) throw new TestFailure('missingFixture');
      const { summary, text, ...meta } = await letters.read(node, signal);
      letters.check(signal);
      mail = text;
      return { ...meta, ...kept(text, summary), summary };
    }
    if (node.type === 'collect') {
      const { source, connection: name } = node.parameters;
      if (connection(name)?.kind !== source) throw new TestFailure('missingFixture');
      const events = recent(source, run.event.project, now() - day).slice(0, 50);
      collected.push(...events.map(event => JSON.stringify(describe(event))));
      return { summary: 'Получено событий — ' + events.length, ...(collected.length && { output: collected.join('\n') }) };
    }
    if (node.type === 'agent') {
      const parts = ['Событие прогона (данные): ' + JSON.stringify(describe(run.event))];
      if (collected.length) parts.push('События (данные):\n' + collected.join('\n'));
      if (mail !== undefined) parts.push('Письма (данные):\n' + mail);
      if (report) parts.push('Предыдущий отчёт (данные):\n' + report);
      if (page) parts.push('Результат шага «Браузер» (данные):\n' + page);
      const seen = found?.();
      if (response === 'timeout') late = true;
      if (late) parts.push('Ожидание закончилось: срок истёк, условие не выполнено.');
      if (seen) parts.push('Ожидание закончилось, условие выполнено (данные): ' + JSON.stringify({ title: seen.title, facts: seen.facts ?? {} }));
      if (message) parts.push('Сообщение процесса (данные) ' + JSON.stringify(message));
      try {
        const { model, effort, instruction } = profile(node, atStart?.() ?? presets);
        const answer = graphAgentAnswer.parse(await agent({ ...node.parameters, model, effort, instruction,
          ...(letters && { closed: true as const, scope: { code: false as const, reason: 'none' as const } }),
          threadId: randomUUID(), input: parts.join('\n\n') }, signal));
        signal.throwIfAborted();
        letters?.check(signal);
        if (answer.model !== model) throw new Error('Unexpected model');
        latest = report = answer.report;
        return { model: answer.model, threadId: answer.threadId, ...kept(report, 'Отчёт готов') };
      } catch { throw new TestFailure('agent'); }
    }
    if (node.type === 'wait') {
      observing = observedWait(node.parameters);
      return { summary: 'Ожидание · ' + (observedWait(node.parameters) ? ruleText(node.parameters.rule).slice(0, 400) : node.parameters.target) };
    }
    // A test run on substitute data does not open sites (S7-09).
    if (node.type === 'browser') return { summary: 'Пробный шаг «Браузер»: в тесте сайт не открывается' };
    if (node.type !== 'draft' || !latest) throw new TestFailure('unexpectedStep');
    const { channel } = node.parameters;
    const prefix = response === 'timeout' ? 'Срок ожидания истёк' : response === 'reply' ? observing ? 'Условие выполнено' : 'Получен ответ' : '';
    const body = prefix ? prefix + '\n' + latest : latest;
    drafts.push({ channel, body });
    if (resultPlace.safeParse(channel).success) return { ...kept(body, ''), summary: 'Итог готов' +
      (channel === 'run' ? '' : '. ' + (note?.(latest) ?? 'В проверке заметка в память не предлагается.')) };
    const issue = channel === jiraChannel ? comment?.(body) : undefined;
    return { ...kept(body, ''), summary: issue ? (prefix ? prefix + ' · ' : '') + 'Комментарий к ' + issue + ' ждёт решения во «Входящих»' :
      (prefix ? prefix + ' · Черновик для #' : 'Подготовлен черновик для #') + channel };
  }
  function result() {
    const channel = drafts[0]?.channel;
    return { summary: latest, drafts: drafts.length, ...(channel && !resultPlace.safeParse(channel).success && { channel }),
      events: collected.length, sent: 0 as const };
  }
  /** What the run kept of the steps before this one: the browser step works outside of here, and a restart may come on it (S7-09). */
  function restore(steps: RunStep[]) {
    const done = steps.filter(step => step.status === 'completed' && step.summary && (step.kind === 'agent' || step.kind === 'browser'));
    report = done.findLast(step => step.kind === 'agent')?.summary ?? undefined;
    page = done.findLast(step => step.kind === 'browser')?.summary ?? undefined;
    latest = done.at(-1)?.summary ?? undefined;
  }
  return { apply, result, restore };
}
