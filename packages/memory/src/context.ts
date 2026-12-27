import { memoryPacket, processMemorySettings, type IndexedMemory, type MemoryEntry, type MemoryPacket } from '@flow/shared';

export interface MemoryTask {
  workflow: string;
  role: string;
  repo?: string;
  title: string;
  budget: number;
  now: number;
}

const terms = (text: string) => new Set((text.toLocaleLowerCase('ru').match(/[\p{L}\p{N}]{3,}/gu) ?? [])
  .map(word => word.slice(0, 5)));

export function visibleToTask(entry: MemoryEntry, task: Pick<MemoryTask, 'role' | 'repo' | 'workflow' | 'now'>) {
  const { source, scope, expiresAt } = entry;
  if (source.internal || (source.repo && source.repo !== task.repo) || (expiresAt && Date.parse(expiresAt) <= task.now))
    return false;
  // A matter holds mail and other texts of the person; a process may have tools that send (S8-09).
  return !['people', 'topic'].includes(scope.kind) && (!('key' in scope) || scope.key ===
    (scope.kind === 'agent' ? task.role : scope.kind === 'workflow' ? task.workflow : task.repo));
}

export function selectContext(rows: IndexedMemory[], task: MemoryTask): MemoryPacket {
  const budget = processMemorySettings.shape.budget.parse(task.budget);
  if (!budget) return [];
  const context: MemoryPacket = [];
  const query = terms([task.title, task.workflow, task.role, task.repo].join(' '));
  const ranked = rows.flatMap(({ entry, revision }) => {
    const { id, text, source, scope, pinned } = entry;
    if (!visibleToTask(entry, task)) return [];
    const score = [...terms(text)].filter(term => query.has(term)).length + (scope.kind === 'user' ? 0 : 1);
    return score || pinned ? [{ score, pinned, note: { id, revision, text, source, scope } }] : [];
  }).sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.score - a.score || a.note.id.localeCompare(b.note.id, 'en'));
  for (const { note } of ranked) {
    if (context.length === 32) break;
    if (JSON.stringify([...context, note]).length <= budget) context.push(note);
  }
  return memoryPacket.parse(context);
}
