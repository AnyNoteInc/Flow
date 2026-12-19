import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { it, expect } from 'vitest';
import { mailPage } from './letters.js';
import { emulateReply, initializeLetters } from './local-mail.js';

it('allows one immutable local plain-text reply to a pinned envelope and rejects added recipients and fields', () => {
  const home = mkdtempSync(join(tmpdir(),'flow-localmail-'));
  const time = () => Date.UTC(2026,11,18,11);
  const target = mailPage(1)!.posts[0]!.target;
  if (target.channel !== 'mail') throw new Error('Missing envelope');
  const job = { operation: randomUUID(), digest: 'c'.repeat(64), target, text: 'Проверю.\nНапишу к вечеру.' };
  const folder = join(home,'state','comm-mail-outbox');
  const send = (change: object) => emulateReply(home,{ ...job,...change },true,time);
  try {
    mkdirSync(join(home,'state'));
    initializeLetters(home);
    for (const change of [{ recipient: 'someone@example.invalid' }, { mailbox: 'support@example.invalid' },
      { recipient: 'one@example.invalid, two@example.invalid' }, { subject: 'Вопрос\r\nCc: more@example.invalid' },
      { cc: ['more@example.invalid'] }, { parent: 'thread-1@example.invalid' }, { references: [] }]) {
      expect(send({ target: { ...target,...change } })).toBe('failed');
      expect(emulateReply(home,{ ...job,target: { ...target,...change } },false,time)).toBe('unknown');
    }
    for (const change of [{ bcc: 'other@example.invalid' },{ attachments: [] },{ text: 'Текст\nBcc: other@example.invalid' }])
      expect(send(change)).toBe('failed');
    expect(readdirSync(join(home,'state'))).toEqual(['comm-mail-inbox']);
    const receipt = send({});
    expect(receipt).toMatchObject({ at: time(), target, digest:job.digest });
    expect(send({})).toEqual(receipt);
    expect(readdirSync(folder)).toEqual([job.operation + '.eml']);
    const path = join(folder,job.operation + '.eml');
    const raw = readFileSync(path,'utf8');
    expect(raw).toContain('From: me@example.invalid\r\nTo: support@example.invalid\r\nSubject: Re: Доступ к стенду\r\n');
    expect(raw).toContain('In-Reply-To: <thread-2@example.invalid>\r\nReferences: <thread-1@example.invalid> <thread-2@example.invalid>\r\n');
    expect(raw).not.toMatch(/^(?:[Bb]?cc|Content-Disposition):/im);
    expect(raw).toMatch(/\r\n\r\nПроверю\.\r\nНапишу к вечеру\.\r\n$/);
    expect(send({ digest: 'c'.repeat(63)+'d' })).toBe('unknown');
    writeFileSync(path,raw.replace(new Date(time()).toUTCString(),new Date(time()+1000).toUTCString()));
    expect(emulateReply(home,job,false,time)).toBe('unknown');
    expect(send({})).toBe('unknown');
    expect(readdirSync(folder)).toHaveLength(1);
    writeFileSync(path,raw.replace('support@','other@'));
    expect(emulateReply(home,job,false,time)).toBe('unknown');
    expect(send({})).toBe('unknown');
  } finally { rmSync(home,{ recursive: true,force: true }); }
});
