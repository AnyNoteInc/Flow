import { randomUUID } from 'node:crypto';
import type { Storage } from '@flow/db';
import type { Redactor } from '@flow/logging';
import { cleanupFindings, type Finding } from '@flow/memory';
import { cleanupAdvice, graphAgentAnswer, type ScheduleTrigger } from '@flow/shared';
import type { ProcessMemories } from './process-memory';
import type { GraphAgent } from './summary';
import { firstDate } from './schedules';

interface Options {
  db: Storage;
  memories: ProcessMemories;
  agent: GraphAgent;
  redactor: Redactor;
  sessionId(): string | undefined;
  reserve(): (() => void) | undefined;
  changed(): void;
  failed(): void;
  zone?(): string;
}

function counts(findings: Finding[]) {
  const value = { duplicate: 0, conflict: 0, expired: 0, unused: 0 };
  for (const { issue } of findings) value[issue]++;
  return value;
}

export function weeklyMemoryCleanup({ db, memories, agent, redactor, reserve, sessionId,
  changed, failed, zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone }: Options) {
  let pending: Promise<void> | undefined;
  let abort: AbortController | undefined;
  let closed = false;
  function tick(time: number) {
    if (closed || pending || db.runs.mode !== 'replay') return;
    const active = sessionId();
    if (!active || !memories.authorized(active)) return;
    const flow = memories.session();
    const { index } = flow;
    const { value, revision } = index.preferences();
    if (!value.cleanup) { index.cleanupDue('off', () => 0); return; }
    const trigger: ScheduleTrigger = { kind: 'schedule', cron: '0 ' + value.hour + ' * * ' + (value.weekday % 7),
      timeZone: zone(), catchUp: true };
    const schedule = JSON.stringify(trigger);
    const next = () => firstDate(trigger, time)!;
    const due = index.cleanupDue(schedule, next);
    if (due > time) return due;
    const rights = db.access.epoch();
    const release = reserve();
    if (!release) return time + 15_000;
    const controller = new AbortController();
    abort = controller;
    const { signal } = controller;
    const timeout = setTimeout(() => controller.abort(), 15_000);
    const current = () => !signal.aborted && !closed && flow.current() && memories.authorized(active) &&
      rights === db.access.epoch() && index.preferences().revision === revision && zone() === trigger.timeZone;
    async function review() {
      const findings = () => cleanupFindings(flow.library.list().items, time);
      const before = findings();
      if (!before.length) { index.completeCleanup(schedule, due, next(), []); return; }
      const threadId = randomUUID();
      // Do not pool notes from independent projects in a shared thread. The
      // analyst receives only counts. The core pairs records and pins IDs.
      const answer = graphAgentAnswer.parse(await agent({
        threadId, role: 'analyst', model: 'default',
        prompt: 'Уборка памяти. Объясни причину каждой категории в JSON reasons. Не предлагай команды и новые факты.',
        input: 'Подготовь предложения для еженедельной уборки памяти.\n\nУборка памяти (данные) ' + JSON.stringify(counts(before)),
      }, signal));
      if (!current() || answer.model !== 'default') return;
      const { reasons } = cleanupAdvice.parse(JSON.parse(answer.report));
      if (redactor.containsSecret(JSON.stringify(reasons))) throw new Error('Sensitive suggestion');
      const allowed = new Set(before.map(row => row.item.entry.id + ':' + row.item.revision + ':' + row.issue));
      const items = findings().flatMap(({ item, keep, issue }) => {
        const { id, scope, source, category, text } = item.entry;
        if (!allowed.has(id + ':' + item.revision + ':' + issue)) return [];
        const proposal = { scope, text, category, by: 'analyst',
          source: { kind: 'cleanup' as const, id: answer.threadId, repo: source.repo, internal: false,
            external: source.external === 'yes' || keep?.entry.source.external === 'yes' ? 'yes' as const :
              source.external === 'no' && (!keep || keep.entry.source.external === 'no') ? 'no' as const : 'unknown' as const } };
        const reason = reasons[issue];
        if (!memories.safe(proposal) || redactor.containsSecret(reason) || (keep && redactor.containsSecret(keep.entry.text))) return [];
        return [{ proposal, reason, fileRevision: item.revision, target: {
          id, operation: 'forget' as const, before: text, issue, keep: keep && { id: keep.entry.id, text: keep.entry.text },
        } }];
      });
      if (current() && index.completeCleanup(schedule, due, next(), items)) changed();
    }
    pending = review().catch(() => { if (!closed && !signal.aborted) failed(); })
      .finally(() => { clearTimeout(timeout); abort = undefined; pending = undefined; release(); });
  }
  return {
    tick, idle: () => pending, revoke() { abort?.abort(); },
    close() { closed = true; abort?.abort(); return pending; },
  };
}
