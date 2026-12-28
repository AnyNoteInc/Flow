import { memoryText, workflowKey } from '@flow/shared';
import { expect, it } from 'vitest';
import { matterOf, noteParts, noteText, noteTitle, textProblem } from './text.js';

it('makes one safe line of any text', () => {
  const text = noteText(' Счёт <b>№ 5</b>\n\tот «Ромашки»:\u200b ${сумма} \u2028 ');
  expect(text).toBe('Счёт ‹b›№ 5‹/b› от «Ромашки»: $ {сумма}');
  expect(memoryText.safeParse(text).success).toBe(true);
  expect(['', 'x'.repeat(1201), 'password: hunter2', 'Обычный текст.'].map(textProblem)).toEqual(['text', 'long', 'secret', undefined]);
});

it('splits a long text at a sentence, a word or in the worst case anywhere, and loses nothing', () => {
  const sentence = 'Письмо от Веры про договор. ';
  const parts = noteParts(sentence.repeat(100));
  expect(parts.length).toBeGreaterThan(2);
  expect(parts.every(part => part.length <= 1200 && part.endsWith('договор.'))).toBe(true);
  expect(parts.join(' ')).toBe(sentence.repeat(100).trim());
  expect(noteParts('слово '.repeat(400)).every(part => part.endsWith('слово'))).toBe(true);
  const emoji = '😀'.repeat(700) + 'а';
  expect(noteParts('а' + emoji).join('')).toBe('а' + emoji);
  expect(noteParts('а' + emoji).some(part => /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(part))).toBe(false);
  expect(noteParts(' \n ')).toEqual([]);
});

it('finds a matter by its title or key and gives a new one a key that can be a file name', () => {
  const known = [{ key: 'pochta', title: 'Почта' }, { key: 'proekt-alfa', title: 'Проект Альфа' }];
  expect(matterOf('почта', known)).toEqual({ key: 'pochta', title: 'Почта', fresh: false });
  expect(matterOf('proekt-alfa', known)).toMatchObject({ title: 'Проект Альфа', fresh: false });
  expect(matterOf('Pochta', known)).toEqual({ key: 'pochta-2', title: 'Pochta', fresh: true });
  expect(matterOf('Ремонт: щётки, ёлка и объём', known).key).toBe('remont-schetki-elka-i-obem');
  for (const title of ['2026', '日本', '../../etc/passwd', 'con', 'Очень длинное название дела, которое не помещается в имя файла'])
    expect(workflowKey.safeParse(matterOf(title, known).key).success, title).toBe(true);
  expect(noteTitle('  Проект\nАльфа ')).toBe('Проект Альфа');
  expect(noteTitle('слово '.repeat(40))!.length).toBeLessThanOrEqual(80);
  expect([noteTitle('—'), noteTitle('ghp_abcdefghijklmnop')]).toEqual([undefined, undefined]);
});
