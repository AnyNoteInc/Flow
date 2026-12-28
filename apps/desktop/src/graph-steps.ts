import type { StepReport } from '@flow/db';
import { randomUUID } from 'node:crypto';
import {
  defaultPresets, graphAgentAnswer, observedWait, resultPlace, ruleText,
  type GraphNode, type ObservedFacts, type Presets, type ReplyOutcome, type RunStep, type RunSummary,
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
  presets?: Presets;
  atStart?: () => Presets;
  message?: string;
  /** What the run waited for and found (S8-10). */
  found?: () => { title: string; facts?: ObservedFacts } | undefined;
  letters?: Letters;
  /** Offers the result as a note and says what became of it; a check has none and writes nothing. */
  note?: (body: string) => string;
}

/** What came of the calls of a step has a limit. */
const maxNews = 24_000;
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

// S6-17.3b: the steps of a published process in the released app. An agent gets the run's event, the letters, the previous
// report and the result of the browser step as data. The result stays in the run; it may also become a note for the memory.
// S8-11: with «Письма» every agent is closed, and the run keeps only a neutral line: the texts are the owner's.
export function graphSteps({ agent, run, presets = defaultPresets, atStart, message, found, letters, note }: Options) {
  let late = false;
  let mail: string | undefined;
  let report: string | undefined;
  let page: string | undefined;
  /** What the agent before the current one reported. */
  let before: string | undefined;
  /** The later of the two: what «Результат» shows. */
  let latest: string | undefined;
  const drafts: Array<{ channel: string; body: string }> = [];
  const kept = (text: string, neutral: string) =>
    ({ summary: letters?.owner ? neutral : text, output: text, ...(letters?.owner && { owner: letters.owner }) });
  /** `news`: what came of the calls this step asked for (S8-06). The agent goes on from its own answer. */
  async function apply(node: GraphNode, signal: AbortSignal, response?: ReplyOutcome, news?: string[]): Promise<StepReport & { summary: string }> {
    signal.throwIfAborted();
    letters?.check(signal);
    if (node.type === 'letters') {
      if (!letters) throw new TestFailure('missingFixture');
      const { summary, text, ...meta } = await letters.read(node, signal);
      letters.check(signal);
      mail = text;
      return { ...meta, ...kept(text, summary), summary };
    }
    if (node.type === 'agent') {
      const parts = ['Событие прогона (данные): ' + JSON.stringify(describe(run.event))];
      if (mail !== undefined) parts.push('Письма (данные):\n' + mail);
      if (!news) before = report;
      if (before) parts.push('Предыдущий отчёт (данные):\n' + before);
      if (page) parts.push('Результат шага «Браузер» (данные):\n' + page);
      const seen = found?.();
      if (response === 'timeout') late = true;
      if (late) parts.push('Ожидание закончилось: срок истёк, условие не выполнено.');
      if (seen) parts.push('Ожидание закончилось, условие выполнено (данные): ' + JSON.stringify({ title: seen.title, facts: seen.facts ?? {} }));
      if (message) parts.push('Сообщение процесса (данные) ' + JSON.stringify(message));
      if (news) parts.push('Ты уже начал этот шаг и ответил (данные):\n' + report, 'С тех пор:\n' + news.join('\n').slice(0, maxNews), 'Закончи шаг и дай полный отчёт о нём.');
      try {
        const { model, effort, instruction } = profile(node, atStart?.() ?? presets);
        const { role, prompt } = node.parameters;
        const answer = graphAgentAnswer.parse(await agent({ role, prompt, model, effort, instruction,
          ...(letters && { closed: true as const, scope: { code: false as const, reason: 'none' as const } }),
          threadId: randomUUID(), input: parts.join('\n\n') }, signal));
        signal.throwIfAborted();
        letters?.check(signal);
        if (answer.model !== model) throw new Error('Unexpected model');
        latest = report = answer.report;
        return { model: answer.model, threadId: answer.threadId, ...kept(report, 'Отчёт готов') };
      } catch { throw new TestFailure('agent'); }
    }
    if (node.type === 'wait' && observedWait(node.parameters)) return { summary: 'Ожидание · ' + ruleText(node.parameters.rule).slice(0, 400) };
    // A test run on substitute data does not open sites (S7-09).
    if (node.type === 'browser') return { summary: 'Пробный шаг «Браузер»: в тесте сайт не открывается' };
    if (node.type !== 'draft' || !latest) throw new TestFailure('unexpectedStep');
    const { channel } = node.parameters;
    const prefix = response === 'timeout' ? 'Срок ожидания истёк' : response === 'reply' ? 'Условие выполнено' : '';
    const body = prefix ? prefix + '\n' + latest : latest;
    drafts.push({ channel, body });
    if (resultPlace.safeParse(channel).success) return { ...kept(body, ''), summary: 'Итог готов' +
      (channel === 'run' ? '' : '. ' + (note?.(latest) ?? 'В проверке заметка в память не предлагается.')) };
    return { ...kept(body, ''), summary: (prefix ? prefix + ' · Черновик для #' : 'Подготовлен черновик для #') + channel };
  }
  function result() {
    const channel = drafts[0]?.channel;
    return { summary: latest, drafts: drafts.length, ...(channel && !resultPlace.safeParse(channel).success && { channel }), sent: 0 as const };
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
