import { expect, it } from 'vitest';
import { firstMatch, relevance, searchable, searchTerms } from '../src/index.js';

const best = (query: string, texts: string[]) => {
  const scores = relevance(texts.map(searchable), searchTerms(query));
  return texts.map((text, i) => ({ text, score: scores[i]! })).filter(row => row.score).sort((a, b) => b.score - a.score).map(row => row.text);
};
const alpha = 'Проект Альфа: согласован отчёт, ждём ответ Олега.';
const pay = 'Сверка PAY-123: проверить оплату до пятницы.';

it.each([
  ['another form of a word', 'оплата', pay], ['ё written as е', 'отчет', alpha], ['a name in another case', 'альфе', alpha],
  ['a question', 'какой прогресс по проекту Альфа?', alpha], ['a short word that ends in a vowel', 'Олег', alpha],
  ['the end of the week', 'пятница', pay], ['a short word with a long ending', 'с отчётами Олегов', alpha], ['an issue key', 'pay-123', pay], ['the start of a key', 'PAY-12', pay],
])('finds a note by %s', (_name, query, text) => {
  expect(best(query, [alpha, pay])[0]).toBe(text);
});

it('keeps a key and a date whole and leaves out what no word of the query fits', () => {
  expect(best('PAY-456', [alpha, pay])).toEqual([]);
  expect(best('2026-12-19', ['2026-12-18 10:15 Письмо', '2026-12-19 09:00 Письмо'])).toEqual(['2026-12-19 09:00 Письмо']);
  expect(best('какой статус у Сигмы', [alpha, 'Какой-то ответ.'])).toEqual([]);
  expect([['счетами', 'Счёт оплачен.'], ['делами', 'Дело закрыто.'], ['сроков', 'Срок до мая.']].map(([query, text]) => best(query!, [text!]).length)).toEqual([1, 1, 1]);
  // A query of common words only still searches for them.
  expect(best('что', ['Что решили.', alpha])).toEqual(['Что решили.']);
  expect(searchTerms('  — «…» ')).toEqual([]);
});

it('puts first the text with more words of the query, then the rarer word and the word as it was typed', () => {
  const texts = ['Проект Бета: прогресс есть.', 'Проект Гамма: начали.', alpha];
  expect(best('прогресс проекта Бета', texts)[0]).toBe(texts[0]);
  expect(best('проект Альфа', texts)[0]).toBe(alpha);
  expect(best('Вера', ['Новая версия.', 'Письмо от Веры.', 'Ответила Вера.'])).toEqual(['Ответила Вера.', 'Новая версия.', 'Письмо от Веры.']);
});

it('points at the found word of the original text', () => {
  const text = 'Договорились: ждём отчёт по PAY-123 от Веры.';
  expect(text.slice(firstMatch(text, searchTerms('отчеты')))).toMatch(/^отчёт/);
  expect(text.slice(firstMatch(text, searchTerms('pay-123')))).toMatch(/^PAY-123/);
  expect(firstMatch(text, searchTerms('Сигма'))).toBe(-1);
});
