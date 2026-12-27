import { credentialLiteral, memoryText, memoryTitle, searchable, workflowKey } from '@flow/shared';

/** The text as a note keeps it: one line without the characters that would end the annotation of the file. */
export function noteText(raw: string) {
  return raw.normalize('NFC').replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\p{Cf}/gu, '')
    .replaceAll('<', '‹').replaceAll('>', '›').replaceAll('${', '$ {').replace(/\s+/g, ' ').trim();
}

/** Splits a long text into notes, at the end of a sentence if there is one, otherwise between words. */
export function noteParts(raw: string, limit = 1200): string[] {
  const parts = [];
  let rest = noteText(raw);
  while (rest.length > limit) {
    const head = rest.slice(0, limit + 1);
    const sentence = Math.max(...['. ', '! ', '? ', '; '].map(end => head.lastIndexOf(end))) + 1;
    const space = head.lastIndexOf(' ');
    const cut = sentence > limit / 2 ? sentence : space > 0 ? space : limit - Number(/[\uD800-\uDBFF]/.test(head[limit - 1]!));
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  return rest ? [...parts, rest] : parts;
}

/** Why a cleaned text cannot be a note. */
export function textProblem(text: string) {
  if (text.length > 1200) return 'long' as const;
  if (memoryText.safeParse(text).success) return;
  // `memoryText` also refuses «password: …» and links with a key.
  return !text ? 'text' as const : 'secret' as const;
}

/** A title of a matter, or undefined when nothing is left of it. */
export function noteTitle(raw: string) {
  const text = noteText(raw);
  const short = text.length > 80 ? noteParts(text, 80)[0]! : text;
  return credentialLiteral(text) ? undefined : memoryTitle.safeParse(short).data;
}

const letters: Record<string, string> = Object.fromEntries([...'абвгдежзийклмнопрстуфхцчшщъыьэюя'].map((letter, i) => [letter,
  'a b v g d e zh z i i k l m n o p r s t u f h c ch sh sch  y  e yu ya'.split(' ')[i]!]));

/** The matter a title means: a known one with the same title or key, otherwise a new key for a new file. */
export function matterOf(title: string, known: readonly { key: string; title: string }[]) {
  const words = searchable(title);
  const same = known.find(item => searchable(item.title) === words) ?? known.find(item => item.key === title);
  if (same) return { ...same, fresh: false };
  const latin = Array.from(words, letter => letters[letter] ?? letter).join('').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const base = (/^[a-z]/.test(latin) ? latin : 'delo' + (latin && '-' + latin)).slice(0, 36).replace(/-+$/, '');
  for (let n = 1; ; n++) {
    const key = n === 1 ? base : base + '-' + n;
    if (workflowKey.safeParse(key).success && !known.some(item => item.key === key)) return { key, title, fresh: true };
  }
}
