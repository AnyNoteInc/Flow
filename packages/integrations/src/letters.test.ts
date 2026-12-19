import { it, expect, vi } from 'vitest';
import letters from './fixtures/letters.json' with { type: 'json' };
import { assembleMailbox, mailPage, localLetters } from './letters.js';

const first = letters[0]!;
const reply = letters[1]!;
const original = (name: string) => first.replace('thread-1',name);

it('reconstructs changed subjects and replies arriving before parents without grouping by subject', () => {
  const { accepted, skipped } = assembleMailbox([reply, first, original('different'), first]);
  expect(skipped).toEqual([]);
  expect(accepted.size).toBe(3);
  expect(accepted.get(0)!.at).toBeGreaterThan(accepted.get(1)!.at);
  expect(accepted.get(0)?.subject).not.toBe(accepted.get(1)?.subject);
  expect(accepted.get(0)!.target).toMatchObject({ chain: 'thread-1@example.invalid', recipient: 'support@example.invalid' });
  expect(accepted.get(1)!.target).toMatchObject({ chain: 'thread-1@example.invalid' });
  expect(accepted.get(2)!.target).toMatchObject({ chain: 'different@example.invalid' });
});
it('quarantines conflicts, cycles, duplicate headers, long inputs and malformed letters without blocking neighbors', () => {
  const other = original('neighbor');
  const cycle = first.replace('Subject:', 'In-Reply-To: <thread-2@example.invalid>\r\nSubject:');
  const cyclic = assembleMailbox([cycle,reply,other]);
  expect([...cyclic.accepted.keys()]).toEqual([2]);
  const conflicts = assembleMailbox([first, first.replace('Проверяем','Поменяли'), reply, other]);
  expect([...conflicts.accepted.keys()]).toEqual([3]);
  for (const invalid of ['broken', first + '1'.repeat(65536), first.replace('From:', 'From: vera@example.invalid\r\nFrom:'),
    first.replace('Subject:', 'Bcc: other@example.invalid\r\nSubject:'), reply.replace('support@', 'other@'),
    first.replace('Subject:', 'References: ' + Array.from({ length: 33 }, (_,i) => '<' + i + '@example.invalid>').join(' ') + '\r\nSubject:')]) {
    expect([...assembleMailbox([invalid,other]).accepted.keys()]).toEqual([1]);
  }
});
it('does not fetch, render, decode attachments, HTML, or nested MIME', () => {
  const fetch = vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('Unexpected network'));
  try {
    for (const record of [letters[2]!,first.replace('text/plain','text/html'),
      first + '<img src="https://example.invalid"/>', first.replace('8bit','base64'),
      first.replace('text/plain','multipart/mixed') + '\r\n--part'.repeat(400)]) {
      const item = assembleMailbox([record]).accepted.get(0)!;
      expect(item.kind).toBe('manual');
      expect(item.text).not.toMatch(/Учебное вложение|Проверяем|img|--part/);
    }
    expect(fetch).not.toHaveBeenCalled();
  } finally { fetch.mockRestore(); }
});
it('reads the initial snapshot, then bridges a missed notification from the last committed position', () => {
  const feed = localLetters();
  const backfill = vi.spyOn(feed,'recover');
  expect(mailPage(0,feed)?.baseline).toBe(true);
  expect(mailPage(1,feed)?.posts[0]?.text).toContain('доступен стенд');
  expect(mailPage(2,feed)?.posts[0]?.kind).toBe('manual');
  expect(backfill).toHaveBeenCalledWith(2);
  expect(mailPage(3,feed)?.posts[0]?.text).toContain('технические работы');
  expect(mailPage(4,feed)).toBeUndefined();
});

it('validates every intermediate reference, including cycles outside the direct parent link', () => {
  const child = reply.replace('thread-2','thread-3').replace('In-Reply-To: <thread-1','In-Reply-To: <thread-2')
    .replace('References: <thread-1@example.invalid>', 'References: <thread-1@example.invalid> <middle@example.invalid> <thread-2@example.invalid>');
  const cyclic = original('middle').replace('Subject:', 'References: <thread-3@example.invalid>\r\nSubject:');
  for (const middle of [original('middle'),cyclic]) {
    const mailbox = assembleMailbox([first,reply,child,middle]);
    expect(mailbox.accepted.has(2)).toBe(false);
    expect(mailbox.accepted.get(1)!.target).toMatchObject({ recipient: 'support@example.invalid' });
  }
});

it('never inherits references through an envelope rejected by message validation', () => {
  const broken = reply.replace(/Subject: [^\r]+\r\n/,'');
  const child = original('child').replace('Subject:', 'In-Reply-To: <thread-2@example.invalid>\r\nSubject:');
  const result = assembleMailbox([first,broken,child]);
  expect(result.skipped).toEqual([1]);
  expect(result.accepted.get(2)!.target).toMatchObject({ chain: 'thread-2@example.invalid' });
});
