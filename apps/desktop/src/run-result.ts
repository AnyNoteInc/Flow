import type { Storage } from '@flow/db';
import { memoryText, type RunSummary, type VersionedWorkflow } from '@flow/shared';
import type { ProcessMemories } from './process-memory';

/** A report as one or two notes: a note is a single line of up to 1200 characters. */
export function noteTexts(report: string) {
  const text = report.replace(/[<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  if (text.length <= 1200) return [text];
  const space = text.lastIndexOf(' ', 1200), cut = space > 800 ? space : 1200;
  return [text.slice(0, cut).trim(), text.slice(cut, cut + 1200).trim()];
}

/**
 * S8-11: «Результат» that goes to the memory of its process. It is a proposal like any other: the note waits for the
 * person in the Inbox, and the run ends well whatever became of it. Always marked as text from outside: the agents may
 * have read a site, letters or a server.
 */
export function proposeResult(db: Storage, memories: ProcessMemories, run: RunSummary, { graph }: VersionedWorkflow, report: string): string {
  try {
    const session = memories.session(), step = db.runs.activeStep(run.id);
    // Reading the cards discards stale ones.
    session.cards();
    const texts = noteTexts(report);
    if (!step || !texts.every(text => memoryText.safeParse(text).success)) return 'Заметка не предложена: такой текст нельзя сохранить в память.';
    if (!session.index.inbox.hasCapacity()) return 'Заметка не предложена: во «Входящих» слишком много неразобранных. Полный текст — здесь.';
    const outcomes = texts.map(text => session.propose({
      scope: { kind: 'workflow', key: run.workflowId }, category: 'fact', text,
      by: graph.nodes.findLast(node => node.type === 'agent')?.parameters.role ?? 'analyst',
      source: { kind: 'step', id: run.id, step: step.id, external: 'yes', internal: false },
    }, 'Результат процесса «' + graph.name + '». Проверьте его перед сохранением в память.'));
    return outcomes.includes('pending') ? 'Заметка ждёт решения во «Входящих».' : 'Такая заметка уже есть.';
  } catch { return 'Заметка не предложена: память сейчас недоступна.'; }
}
