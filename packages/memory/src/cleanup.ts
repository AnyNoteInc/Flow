import { scopeName, type CleanupIssue, type IndexedMemory } from '@flow/shared';

export type Finding = { issue: CleanupIssue; item: IndexedMemory; keep?: IndexedMemory };
const windowMs = 90 * 86_400_000;
const normalize = (text: string) => text.toLocaleLowerCase('ru').normalize('NFC').trim().replace(/\s+/gu, ' ').replace(/[.!]$/, '');

// Deliberately narrow. Different numbers outside a named setting, or similar
// words in two projects, are not sufficient evidence of a contradiction.
function variants(text: string) {
  const pair = /^([\p{L}][\p{L}0-9 _-]{1,64})\s*[:=]\s*(\S.+|\S)$/u.exec(text);
  if (pair) return ['value:' + pair[1]!.trim(), pair[2]!] as const;
  if (/^(не )?(использовать|запускать|проверять|отправлять|включать|разрешать) /u.test(text))
    return ['rule:' + text.replace(/^не /u, ''), text.startsWith('не ') ? 'no' : 'yes'] as const;
}

// Work only on the caller's accessible index. Keep one pinned or most recent
// copy, never use an expired record as the surviving half of a pair.
export function cleanupFindings(rows: IndexedMemory[], now: number) {
  const groups = new Map<string, { notes: Map<string, IndexedMemory>; variants: Map<string, { value: string; item: IndexedMemory }> }>();
  const findings: Finding[] = [];
  const sorted = [...rows].sort((a, b) => Number(b.entry.pinned) - Number(a.entry.pinned) ||
    Date.parse(b.entry.confirmedAt) - Date.parse(a.entry.confirmedAt) || a.entry.id.localeCompare(b.entry.id, 'en'));
  for (const item of sorted) {
    const { entry, lastUsed } = item;
    const { scope, source, pinned, expiresAt } = entry;
    if (scope.kind === 'team' || scope.kind === 'people' || source.internal) continue;
    if (expiresAt && Date.parse(expiresAt) <= now) {
      if (!pinned) findings.push({ issue: 'expired', item });
      continue;
    }
    const key = JSON.stringify([scopeName(scope), item.revision, source.repo, entry.category]);
    const group = groups.get(key) ?? { notes: new Map<string, IndexedMemory>(), variants: new Map() };
    groups.set(key, group);
    const text = normalize(entry.text);
    const same = group.notes.get(text);
    if (same) {
      if (!pinned) findings.push({ issue: 'duplicate', item, keep: same });
      continue;
    }
    group.notes.set(text, item);
    // A matter and the letters of a week are a record of what happened: «Проект: начали», then «Проект: готово» (S8-09).
    const pair = scope.kind === 'topic' || entry.by === 'mail-reviewer' ? undefined : variants(text);
    if (pair) {
      const opposite = group.variants.get(pair[0]);
      if (opposite && opposite.value !== pair[1]) {
        if (!pinned) findings.push({ issue: 'conflict', item, keep: opposite.item });
        continue;
      }
      group.variants.set(pair[0], { item, value: pair[1] });
    }
    if (!pinned && lastUsed !== null && now - Date.parse(lastUsed) >= windowMs)
      findings.push({ issue: 'unused', item });
  }
  const priority = { duplicate: 0, conflict: 1, expired: 2, unused: 3 };
  return findings.sort((a, b) => priority[a.issue] - priority[b.issue]);
}
