// S8-09: one way to compare words for notes, files of Codex memory and the agents' search. A Russian ending is cut off,
// not looked up, so another form of a word counts less than the word as it was typed.
const fold = (text: string) => text.normalize('NFKD').replace(/\p{M}+/gu, '').toLocaleLowerCase('ru');
const words = /[\p{L}\p{N}]+/gu;

/** The words of a text as the search compares them: lower case, «ё» as «е», one space between them. */
export const searchable = (text: string) => (fold(text).match(words) ?? []).join(' ');

// Words of a question that say nothing about its subject.
const common = new Set(fold('как какой какая какое какие что где когда кто чего почему зачем сколько есть был была было были ' +
  'это этот эта эти для про над под при или мне мой моя мои наш все the and for what how who').split(' '));

function stem(word: string) {
  if (/\d/.test(word) || word.length < 4) return word;
  if (word.length === 4) return word.replace(/[аеиоуыэюяь]$/u, '');
  // «счетами» and «сроков» are longer than the word itself by more than the general cut allows.
  const plain = /^\p{L}{3,}(?=[ая]ми$)|^\p{L}{4,}(?=(?:[ая][мх]|[ое][вм]|ей)$)/u.exec(word)?.[0].length ?? word.length;
  return word.slice(0, Math.min(plain, word.length - 1, Math.max(5, word.length - 3)));
}

export interface SearchTerm { word: string; stem: string }
export function searchTerms(query: string): SearchTerm[] {
  // «PAY-123» or a date is a name: its parts stand together.
  const typed = [...new Set(fold(query).match(/[\p{L}\p{N}]+(?:[-_./:][\p{L}\p{N}]+)*/gu))];
  const telling = typed.filter(item => (item.length > 2 || /\d\d/.test(item)) && !common.has(item.match(words)![0]));
  return (telling.length ? telling : typed).slice(0, 16).map(item => {
    const parts = item.match(words)!;
    return { word: parts.join(' '), stem: parts.with(-1, stem(parts.at(-1)!)).join(' ') };
  });
}

/** How well searchable texts fit the terms. A word that few of them have says more than one they share; 0 means no match. */
export function relevance(texts: readonly string[], terms: readonly SearchTerm[]): number[] {
  const rows = texts.map(text => terms.map(({ word, stem }) =>
    (' ' + text).includes(' ' + word) ? 1 : (' ' + text).includes(' ' + stem) ? 0.75 : 0));
  const weights = terms.map((_, i) => 1 + Math.log(rows.length / (rows.filter(row => row[i]).length || 1)));
  return rows.map(row => row.reduce<number>((sum, fit, i) => sum + fit * weights[i]!, 0));
}

/** Where the first found word stands in the original text, or -1. */
export function firstMatch(text: string, terms: readonly SearchTerm[]) {
  const tokens = Array.from(text.matchAll(/[\p{L}\p{N}\p{M}]+/gu), ({ 0: token, index }) => ({ index, token: fold(token) }));
  for (const form of ['word', 'stem'] as const) for (const term of terms) {
    const parts = term[form].split(' ');
    const found = tokens.find((_, i) => parts.every((part, k) =>
      k < parts.length - 1 ? tokens[i + k]?.token === part : tokens[i + k]?.token.startsWith(part)));
    if (found) return found.index;
  }
  return -1;
}

/** The part of a long text around the first found word. */
export function excerptOf(text: string, query: string, size = 236) {
  if (text.length <= size + 4) return text;
  const start = Math.max(0, Math.min(text.length - size, firstMatch(text, searchTerms(query)) - 65));
  const fragment = text.slice(start, start + size).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '');
  return (start ? '…' : '') + fragment + (start + fragment.length < text.length ? '…' : '');
}
