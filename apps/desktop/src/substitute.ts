import { createHash } from 'node:crypto';
import {
  isDailyMail, mailSource, workflowDocument, type ProcessEvent, type WorkflowDocument, type WorkflowValidation,
} from '@flow/shared';
import type { Letters } from './graph-steps';
import { firstDate } from './schedules';

/**
 * S6-17.3c: data for a test run outside the test profile. It is built from the process itself, and
 * the title of its event says it is a test one. Change the version when the data changes, so
 * earlier reports stop counting as a fresh test.
 */
export const substituteVersion = 'company-substitute-1';
export const substituteFixture = createHash('sha256').update(JSON.stringify({ substitute: substituteVersion })).digest('hex');

// A draft may never request a real computer turn, even in a live profile.
export const dailyMailPreview = {
  events: 1, sent: 0,
  summary: 'Процесс готов к работе. Проверка не открывала почту и не обращалась к Codex. ' +
    'Пример заметки: 15 мая · Анна · План встречи — согласовать повестку до 16 мая.',
} as const;
/** Not derived from the words above: a new wording must not make the approved check of a running process stale (S8-11). */
export const dailyMailFixture = '6f125ab0fac5300f8017dde425a72803282d7fb95cb11702d6f2e079d05f3ada';

const substituteLetters = [
  '2026-05-15 10:20 МСК · Анна (пример) · План встречи — Просит согласовать повестку до 16 мая.',
  '2026-05-15 12:05 МСК · Игорь (пример) · Договор с подрядчиком — Правки внесены, до 18 мая нужна ваша подпись.',
  '2026-05-15 16:40 МСК · Рассылка (пример) · Новости отдела — Итоги недели, действий не требуется.',
];

export function substituteData(graph: WorkflowDocument, now: () => number = Date.now) {
  const event: ProcessEvent = { source: graph.trigger.kind === 'schedule' ? 'schedule' : 'manual', project: graph.project, key: 'substitute-run',
    title: 'Проверка · ' + graph.name, time: new Date(now()).toISOString() };
  // S8-11: a check never opens the mailbox. Its letters are made up, and so is their date.
  const letters: Letters = { check() {}, read: async () => ({ summary: 'Писем-примеров — ' + substituteLetters.length, text: substituteLetters.join('\n') }) };
  return { run: { event }, ...(mailSource(graph) && { letters }) };
}

/** Which processes a test run outside the test profile can check. Steps «Поток» no longer has are refused before this. */
export function substituteValidation(value: WorkflowDocument): WorkflowValidation {
  const parsed = workflowDocument.safeParse(value);
  if (!parsed.success) return { ok: false, reason: 'forbidden' };
  try { firstDate(parsed.data.trigger); } catch { return { ok: false, reason: 'forbidden' }; }
  return { ok: true, fixture: isDailyMail(parsed.data) ? dailyMailFixture : substituteFixture };
}
