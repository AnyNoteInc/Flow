import { createHash } from 'node:crypto';
import {
  isDailyMail, mailSource, observedWait, workflowDocument, type ProcessEvent, type RoutedEvent, type ServiceConnection, type SourceKind, type WorkflowDocument, type WorkflowValidation,
} from '@flow/shared';
import type { Letters } from './company-summary';
import type { MessageAreas } from './message-routing';
import { firstDate } from './schedules';

/**
 * S6-17.3c: data for a test run outside the test profile. It is built from the process itself:
 * the trigger gives the run's event, each collect step gets three events of its system for the
 * process's project. Nothing is read from the company or recorded from a real system; every
 * title says the event is a test one. Change the version when the data changes, so earlier
 * reports stop counting as a fresh test.
 */
export const substituteVersion = 'company-substitute-1';
export const substituteFixture = createHash('sha256').update(JSON.stringify({ substitute: substituteVersion })).digest('hex');

// A draft may never request a real computer turn, even in a live profile.
export const dailyMailPreview = {
  events: 1, sent: 0,
  summary: 'Учебная сводка по вымышленному письму. 15 мая · Анна · План встречи. Согласовать повестку до 16 мая. ' +
    'Проверили схему без обращения к почте, экрану и Codex. Память не менялась.',
} as const;
export const dailyMailFixture = createHash('sha256').update(JSON.stringify(dailyMailPreview)).digest('hex');

const substituteLetters = [
  '2026-05-15 10:20 МСК · Анна (учебное письмо) · План встречи — Просит согласовать повестку до 16 мая.',
  '2026-05-15 12:05 МСК · Игорь (учебное письмо) · Договор с подрядчиком — Правки внесены, до 18 мая нужна ваша подпись.',
  '2026-05-15 16:40 МСК · Рассылка (учебное письмо) · Новости отдела — Итоги недели, действий не требуется.',
];
const kinds: Record<SourceKind, { type: string; state: string; level?: ProcessEvent['level'] }> = {
  sentry: { type: 'issue.created', state: 'unresolved', level: 'error' },
  gitlab: { type: 'mr.comment', state: 'opened' },
  jira: { type: 'issue.updated', state: 'open' },
};

export function substituteData(graph: WorkflowDocument, now: () => number = Date.now) {
  const { trigger, project } = graph;
  const time = (offset: number) => new Date(now() - offset * 60_000).toISOString();
  const event: ProcessEvent = trigger.kind === 'event'
    ? { source: trigger.source, eventType: trigger.event, project, key: 'substitute-run', title: 'Тестовое событие · ' + trigger.event,
      time: time(0), externalId: 'substitute-run' }
    : { source: trigger.kind === 'schedule' ? 'schedule' : 'manual', project, key: 'substitute-run',
      title: 'Тестовый запуск · ' + graph.name, time: time(0) };
  function recent(source: SourceKind, of: string, since: number): RoutedEvent[] {
    if (of !== project) return [];
    const kind = kinds[source];
    return [1, 2, 3].map(index => ({
      source, eventType: kind.type, project, state: kind.state, ...(kind.level && { level: kind.level }),
      key: 'substitute-' + source + '-' + index, externalId: 'substitute-' + index,
      fingerprint: createHash('sha256').update('substitute:' + source + ':' + index).digest('hex'),
      title: 'Тестовое событие ' + index + ' · ' + source + ' · ' + project, time: time(index * 10),
    })).filter(item => Date.parse(item.time) >= since);
  }
  // S8-11: a check never opens the mailbox. Its letters are made up, and so is their date.
  const letters: Letters = { check() {}, read: async () => ({ summary: 'Учебных писем — ' + substituteLetters.length, text: substituteLetters.join('\n') }) };
  return { run: { event }, recent, ...(mailSource(graph) && { letters }) };
}

/**
 * Which processes a test run outside the test profile can check. Every collect step names a saved
 * company connection of its own system; a wait names anything an observation can follow. A process started
 * by a message answers in the same conversation (S6-17.5c): there is no channel for notices.
 */
export function substituteValidation(connection: (name: string) => ServiceConnection | undefined, area?: MessageAreas) {
  function validate(value: WorkflowDocument): WorkflowValidation {
    const parsed = workflowDocument.safeParse(value);
    if (!parsed.success) return { ok: false, reason: 'forbidden' };
    const { nodes, trigger } = parsed.data;
    try { firstDate(trigger); } catch { return { ok: false, reason: 'forbidden' }; }
    if (isDailyMail(parsed.data)) return { ok: true, fixture: dailyMailFixture };
    if (trigger.kind === 'message') {
      const outgoing = nodes.find(node => node.type === 'communicate');
      if (!outgoing || !area?.(trigger)) return { ok: false, reason: 'missingFixture' };
      return outgoing.parameters.target === 'origin' ? { ok: true, fixture: substituteFixture } : { ok: false, reason: 'forbidden' };
    }
    for (const node of nodes) {
      if (node.type === 'collect' && connection(node.parameters.connection)?.kind !== node.parameters.source)
        return { ok: false, reason: 'missingFixture' };
      // S8-10: the old form of a wait names an object of a company connection, and nothing reads those any more.
      if (node.type === 'wait' && !observedWait(node.parameters)) return { ok: false, reason: 'removed' };
    }
    return { ok: true, fixture: substituteFixture };
  }
  return { validate, fixture: substituteFixture };
}
