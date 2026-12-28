import { createHash } from 'node:crypto';
import {
  factName, factText, plainText, type ObservationKind, type ObservationRule, type ObservedFacts, type Reading,
} from '@flow/shared';

// S8-10: whether what was read now means the condition of the observation. Pure: no clock, no storage, no model.

/** These are compared by their facts; the text of the others is all there is. */
const factual: readonly ObservationKind[] = ['github', 'gitlab', 'jira', 'path', 'repository'];
const ago = /(?:^|(?<=[\s(·,]))(?:\d+|an?|one|about \d+|около \d+)\s*(?:с|сек\p{L}*|мин\p{L}*|ч|час\p{L}*|дн\p{L}*|день|недел\p{L}*|месяц\p{L}*|год\p{L}*|лет|s|secs?|seconds?|m|mins?|minutes?|h|hours?|hrs?|days?|weeks?|months?|years?)\.?\s+(?:назад|ago)(?!\p{L})/giu;
/** The text without what changes by itself: the time of day, «5 минут назад», addresses of links, spaces. */
export function settled(text: string) {
  return text.replace(/(?<![a-z0-9+.-])[a-z0-9+.-]+:\/\/\S+/gi, ' ').replace(ago, ' ').replace(/(?:только что|just now)/gi, ' ')
    .replace(/(?<!\d)\d{1,2}:\d{2}(?::\d{2})?(?:\s?[ap]m\b)?(?!\d)/gi, ' ').replace(/\s+/g, ' ').trim();
}
export function fingerprint(kind: ObservationKind, reading: Pick<Reading, 'text' | 'facts'>) {
  const content = factual.includes(kind) ? JSON.stringify(Object.entries(reading.facts).sort(([a], [b]) => a < b ? -1 : 1)) : settled(reading.text);
  return createHash('sha256').update(content).digest('hex');
}

const scales: Record<string, number> = { k: 1e3, K: 1e3, M: 1e6, B: 1e9, 'тыс': 1e3, 'млн': 1e6, 'млрд': 1e9 };
const unitWords = new Set(['%', 'ms', 's', 'min', 'h', 'ns', 'us', 'µs', 'b', 'kb', 'mb', 'gb', 'tb', 'kib', 'mib', 'gib', 'tib', 'мс', 'с', 'сек', 'мин', 'ч', 'б', 'кб', 'мб', 'гб', 'тб', '₽', '$', '€']);
const written = /[-−]?(?:\d{1,3}(?:[ \u00a0\u202f]\d{3})+(?!\d)(?:[.,]\d+)?|\d+(?:[.,]\d+)*)/;
/** `1 234,5`, `1,234.5`, `12.5K`, `99.9 %`. `1,234` may be either and is no number. */
export function numberIn(text: string, after?: string): { value: number; unit: string } | undefined {
  const start = after === undefined ? 0 : fold(text).indexOf(fold(after));
  if (start < 0) return undefined;
  const rest = fold(text, false).slice(start + (after === undefined ? 0 : fold(after).length));
  const match = written.exec(rest);
  if (!match) return undefined;
  const digits = match[0].replace(/−/g, '-').replace(/[ \u00a0\u202f]/g, '');
  const commas = digits.split(',').length - 1, dots = digits.split('.').length - 1;
  let plain: string;
  if (commas && dots) {
    const decimal = digits.lastIndexOf(',') > digits.lastIndexOf('.') ? ',' : '.';
    if (!new RegExp(decimal === ',' ? '^-?\\d{1,3}(?:\\.\\d{3})+,\\d+$' : '^-?\\d{1,3}(?:,\\d{3})+\\.\\d+$').test(digits)) return undefined;
    plain = digits.replaceAll(decimal === ',' ? '.' : ',', '').replace(',', '.');
  } else if (commas > 1 || dots > 1) {
    if (!/^-?\d{1,3}(?:[.,]\d{3})+$/.test(digits)) return undefined;
    plain = digits.replace(/[.,]/g, '');
  } else {
    if (/^-?[1-9]\d{0,2},\d{3}$/.test(digits) && digits === match[0].replace(/−/g, '-')) return undefined;
    plain = digits.replace(',', '.');
  }
  const word = /^\s?(%|₽|\$|€|\p{L}{1,4}(?!\p{L}))/u.exec(rest.slice(match.index + match[0].length))?.[1] ?? '';
  const unit = unitWords.has(word.toLowerCase()) ? word.toLowerCase() : '';
  const value = Number(plain) * (unit ? 1 : scales[word] ?? 1);
  return Number.isFinite(value) ? { value, unit } : undefined;
}
/** Letters only change their case here, never their number: a place in one is the same place in the other. */
function fold(text: string, lower = true) {
  const plain = text.replace(/[\u00a0\u202f\t]/g, ' ');
  return lower ? [...plain].map(char => { const small = char.toLowerCase(); return small.length === char.length ? small : char; }).join('') : plain;
}
const same = (a: string, b: string) => a.normalize('NFC').trim().toLowerCase() === b.normalize('NFC').trim().toLowerCase();

function measured(kind: ObservationKind, rule: Extract<ObservationRule, { kind: 'number' }>, reading: Pick<Reading, 'text' | 'facts'>) {
  // Any series of a chart may cross the limit; one is named by its label.
  if (kind === 'grafana' && rule.after === undefined) {
    const value = reading.facts.last ?? (rule.op === 'above' ? reading.facts.highest : reading.facts.lowest);
    return typeof value === 'number' ? { value, unit: '' } : undefined;
  }
  return numberIn(reading.text, rule.after);
}
/** The number the rule compares, for the person who writes the rule. */
export function numberOf(kind: ObservationKind, rule: ObservationRule, reading: Pick<Reading, 'text' | 'facts'>) {
  return rule.kind === 'number' ? measured(kind, rule, reading)?.value ?? null : null;
}
/** Whether the condition is met in this reading alone; null for a rule that needs two of them or Codex, undefined when it cannot be told. */
export function holdsNow(kind: ObservationKind, rule: ObservationRule, reading: Pick<Reading, 'title' | 'text' | 'facts'>): boolean | null | undefined {
  switch (rule.kind) {
    case 'changed': return rule.fact && reading.facts[rule.fact] === undefined ? undefined : null;
    case 'words': return null;
    case 'contains': return fold(reading.title + '\n' + reading.text).replace(/\s+/g, ' ').includes(fold(rule.text).replace(/\s+/g, ' ')) === !rule.gone;
    case 'number': {
      const found = measured(kind, rule, reading);
      return found && (rule.op === 'above' ? found.value > rule.value : found.value < rule.value);
    }
    case 'status': {
      const value = reading.facts[rule.fact];
      return value === undefined ? undefined : same(String(value), rule.is) || same(factText(rule.fact, value), rule.is);
    }
  }
}

export interface Before { fingerprint: string; holds: boolean | null; title: string; facts: ObservedFacts; text: string | null }
/**
 * `base` and `changed` are kept as readings, `same` is not. `match` tells the person, `ask` asks Codex, `check` says that
 * the number or the fact is not there any more, which is never a firing.
 */
export interface Judged { outcome: 'base' | 'same' | 'changed' | 'match' | 'ask' | 'check'; fingerprint: string; holds: boolean | null }
/**
 * The first reading is what later ones are compared with and tells nothing. A process that waits is different: a request
 * that is merged already fulfils its wait at once, or it would wait until its deadline.
 */
export function judge(kind: ObservationKind, rule: ObservationRule, reading: Reading, before: Before | undefined, waiting: boolean): Judged {
  const print = fingerprint(kind, reading), now = holdsNow(kind, rule, reading);
  if (now === undefined) return { outcome: 'check', fingerprint: print, holds: before?.holds ?? null };
  if (!before) return { fingerprint: print, holds: now ?? (rule.kind === 'words' ? false : null),
    outcome: waiting && now ? 'match' : waiting && rule.kind === 'words' ? 'ask' : 'base' };
  const moved = print !== before.fingerprint;
  const quiet = moved ? 'changed' as const : 'same' as const;
  switch (rule.kind) {
    case 'changed': return { fingerprint: print, holds: null,
      outcome: rule.fact ? reading.facts[rule.fact] !== before.facts[rule.fact] ? 'match' : quiet : moved ? 'match' : 'same' };
    case 'words': return { fingerprint: print, holds: before.holds, outcome: moved ? 'ask' : 'same' };
    case 'number': {
      const old = before.text === null || kind === 'grafana' ? undefined : numberIn(before.text, rule.after);
      // 900 ms after 1,2 s is no fall below a limit, only another unit.
      if (old && old.unit !== measured(kind, rule, reading)!.unit) return { outcome: 'check', fingerprint: print, holds: before.holds };
    }
  }
  return { fingerprint: print, holds: now, outcome: now && !before.holds ? 'match' : quiet };
}

const line = (text: string, max: number) => text.length > max ? text.slice(0, max - 1).trimEnd() + '…' : text;
/** One or two lines for the card. What was read is a stranger's text: links go, and what looks like a secret is not shown. */
export function summary(kind: ObservationKind, rule: ObservationRule, reading: Reading, before: Before | undefined): string {
  const parts: string[] = [];
  if (rule.kind === 'number') {
    const value = numberOf(kind, rule, reading), old = before?.text === undefined || before.text === null ? null : numberOf(kind, rule, { ...before, text: before.text });
    if (value !== null) parts.push((rule.after ? rule.after + ': ' : '') + (old !== null && old !== value ? factText('', old) + ' → ' : '') + factText('', value));
  } else if (rule.kind === 'contains') parts.push(rule.gone ? `Текста «${rule.text}» больше нет.` : `Появился текст «${rule.text}».`);
  else if (factual.includes(kind)) {
    const named = rule.kind === 'status' ? rule.fact : undefined;
    for (const name of new Set([...(named ? [named] : []), ...Object.keys(reading.facts)])) {
      const value = reading.facts[name], old = before?.facts[name];
      if (value === undefined || name === 'updated' || (name !== named && (old === undefined || old === value))) continue;
      parts.push(factName(name) + ': ' + (old === undefined || old === value ? '' : factText(name, old) + ' → ') + factText(name, value));
      if (parts.length === 4) break;
    }
    // A label, a description or a reviewer: the server only says that something of it is new.
    if (!parts.length && before && reading.facts.updated !== before.facts.updated) parts.push('Обновлено, состояние прежнее.');
  } else if (before?.text) {
    const known = new Set(before.text.split('\n').map(settled));
    const fresh = reading.text.split('\n').find(text => settled(text) && !known.has(settled(text)));
    if (fresh) parts.push('Теперь: ' + line(fresh.trim(), 240));
  }
  return plainText([line(reading.title, 200), ...parts].filter(Boolean).join('\n'), 500) ?? 'Прочитанное изменилось.';
}
