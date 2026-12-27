import { cleanupFindings } from '@flow/memory';
import type { CleanupIssue, ScheduleTrigger } from '@flow/shared';
import type { ProcessMemories } from './process-memory';
import { firstDate } from './schedules';

interface Options {
  memories: ProcessMemories;
  sessionId(): string | undefined;
  changed(): void;
  failed(): void;
  zone?(): string;
}

const reasons: Record<CleanupIssue, string> = {
  duplicate: 'В этой области есть такая же заметка. Одной достаточно.',
  conflict: 'Заметка расходится с другой, более новой или закреплённой.',
  expired: 'Срок заметки прошёл.',
  unused: 'Процессы не пользовались этой заметкой больше трёх месяцев.',
};
const retryAfter = 3_600_000;

/**
 * Once a week the core looks for notes that repeat, contradict each other, are out of date or were not used, and asks
 * about each on a card. No model takes part (S8-09): every finding has one plain reason.
 */
export function weeklyMemoryCleanup({ memories, sessionId, changed, failed,
  zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone }: Options) {
  let retryAt = 0;
  /** Returns when to come back, or nothing while nobody is signed in. */
  function tick(time: number) {
    const active = sessionId();
    if (!active || !memories.authorized(active)) return;
    if (time < retryAt && retryAt - time <= retryAfter) return retryAt;
    try { return run(time); }
    catch {
      failed();
      return retryAt = time + retryAfter;
    }
  }
  function run(time: number) {
    const { index, library } = memories.session();
    const { value } = index.preferences();
    if (!value.cleanup) { index.cleanupDue('off', () => 0); return; }
    const trigger: ScheduleTrigger = { kind: 'schedule', cron: '0 ' + value.hour + ' * * ' + (value.weekday % 7),
      timeZone: zone(), catchUp: true };
    const schedule = JSON.stringify(trigger);
    const next = () => firstDate(trigger, time)!;
    const due = index.cleanupDue(schedule, next);
    if (due > time) return due;
    const items = cleanupFindings(library.list(), time).flatMap(({ item, keep, issue }) => {
      const { id, scope, source, category, text } = item.entry;
      const either = [source.external, ...(keep ? [keep.entry.source.external] : [])];
      const proposal = { scope, text, category, by: 'cleanup',
        source: { kind: 'cleanup' as const, id: 'weekly', repo: source.repo, internal: false,
          external: either.includes('yes') ? 'yes' as const : either.every(value => value === 'no') ? 'no' as const : 'unknown' as const } };
      return memories.safe(proposal) ? [{ proposal, reason: reasons[issue], fileRevision: item.revision, target: {
        id, operation: 'forget' as const, before: text, issue, keep: keep && { id: keep.entry.id, text: keep.entry.text },
      } }] : [];
    });
    const following = next();
    if (index.completeCleanup(schedule, due, following, items)) changed();
    return following;
  }
  return { tick };
}
