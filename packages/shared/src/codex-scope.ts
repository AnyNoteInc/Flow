import { z } from 'zod';
import { workflowKey } from './workflows.ts';
import { repositorySummary, type RepositoryRecord } from './repositories.ts';

// What one Codex thread may see of a repository (S6-13, open question 2).
// Code and screenshots leave the laptop only for a single enabled repository
// whose «Код не покидает периметр» flag is off. Everything else runs sealed:
// an empty working folder, no diff, no screen, and code fragments removed
// from the text.
export const sealedReason = z.enum(['perimeter', 'disabled', 'several', 'none']);
export type SealedReason = z.infer<typeof sealedReason>;
export const threadScope = z.discriminatedUnion('code', [
  z.strictObject({ code: z.literal(false), reason: sealedReason }),
  z.strictObject({ code: z.literal(true), repository: workflowKey, location: repositorySummary.shape.location }),
]);
export type ThreadScope = z.infer<typeof threadScope>;

type Linked = Pick<RepositoryRecord, 'id' | 'perimeter' | 'enabled' | 'workflows'> & { location: string };

// Repositories name the processes they serve. A process tied to none, or to
// more than one, never receives a repository's code.
export function workflowScope(workflowId: string, repositories: readonly Linked[]): ThreadScope {
  const linked = repositories.filter(item => item.workflows.includes(workflowId));
  if (!linked.length) return { code: false, reason: 'none' };
  if (linked.some(item => item.perimeter)) return { code: false, reason: 'perimeter' };
  if (linked.some(item => !item.enabled)) return { code: false, reason: 'disabled' };
  if (linked.length > 1) return { code: false, reason: 'several' };
  const [item] = linked;
  return threadScope.parse({ code: true, repository: item!.id, location: item!.location });
}

export const sealedNotice: Record<SealedReason, string> = {
  perimeter: 'Код не покидает периметр: Codex получает только текст события, без файлов, изменений и снимков экрана.',
  disabled: 'Репозиторий выключен: Codex не получает его код и снимки экрана.',
  several: 'Процесс связан с несколькими репозиториями: Codex работает без кода и снимков экрана.',
  none: 'Процесс не связан с репозиторием: Codex работает без кода и снимков экрана.',
};

const placeholder = '[код скрыт: репозиторий не покидает периметр]';
// Hides from a run of backticks to the next run of that length, or to the nearest one.
// Written as a scan because a pattern takes cubic time on a long run of backticks.
function withoutInline(line: string) {
  if (!line.includes('`')) return line;
  const missing = new Set<number>();
  let out = '', from = 0;
  for (let open = line.indexOf('`'); open >= 0; open = line.indexOf('`', open)) {
    let start = open;
    while (line[start] === '`') start++;
    const size = start - open;
    let close = missing.has(size) ? -1 : line.indexOf('`'.repeat(size), start);
    if (close < 0) { missing.add(size); close = line.indexOf('`', start); }
    if (close < 0) break;
    while (line[close] === '`') close++;
    out += line.slice(from, open) + '[код скрыт]';
    from = open = close;
  }
  return out + line.slice(from);
}
// Fenced blocks, unified diffs, source excerpts and inline `code` spans are
// dropped from a sealed thread's text. A fence left open hides everything after it.
export function withoutCode(text: string) {
  const out: string[] = [];
  let fence: string | undefined;
  let hunk = false;
  let hidden = false;
  const hide = () => { if (!hidden) out.push(placeholder); hidden = true; };
  for (const line of text.split(/\r?\n/)) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && !line.trim().slice(marker.length).trim()) fence = undefined;
      continue;
    }
    if (marker) { fence = marker; hide(); continue; }
    if (/^(?:diff --git |index [0-9a-f]+\.\.|@@ |\+\+\+ |--- (?:a\/|b\/|\/dev\/null))/.test(line)) { hunk = true; hide(); continue; }
    if (hunk && /^(?:[ +\\-]|$)/.test(line)) { hide(); continue; }
    hunk = false;
    if (/^\s*(?:>\s*)?\d+\s*[|│]/.test(line) ||
        /^(?: {4}|\t)\S/.test(line) && /[;{}]|\breturn\b|\bfunction\b|=>/.test(line)) { hide(); continue; }
    hidden = false;
    out.push(withoutInline(line));
  }
  return out.join('\n');
}
