import { describe, expect, it } from 'vitest';
import { commTarget, serviceConnection, telegramAnswer, telegramChat, telegramConnection, telegramCursor, telegramLogin } from '../src/index.js';

describe('Telegram under the own account (S6-11)', () => {
  const connection = { kind: 'telegram', name: 'tg-work', apiId: 123456, apiHash: '${secret:telegram-api-hash}', chats: ['5101', '-1002001'] };
  it('keeps the api_hash as a reference and lists chosen chats once', () => {
    expect(telegramConnection.safeParse(connection).success).toBe(true);
    expect(serviceConnection.safeParse(connection).success).toBe(true);
    expect(telegramConnection.safeParse({ ...connection, apiHash: '0123456789abcdef0123456789abcdef' }).success).toBe(false);
    expect(telegramConnection.safeParse({ ...connection, chats: ['5101', '5101'] }).success).toBe(false);
    expect(telegramConnection.safeParse({ ...connection, chats: ['-0'] }).success).toBe(false);
    expect(telegramConnection.safeParse({ ...connection, apiId: 0 }).success).toBe(false);
  });
  it('answers groups by their negative chat id', () => {
    const target = { channel: 'telegram', connection: 'tg-work', chat: '-1002001', peer: '5102', replyTo: '7340032' };
    expect(commTarget.safeParse(target).success).toBe(true);
    expect(commTarget.safeParse({ ...target, peer: '-5102' }).success).toBe(false);
  });
  it('shows the sign-in step without the number, the code or the password', () => {
    expect(telegramLogin.safeParse({ step: 'code', via: 'sms', length: 5, error: 'flood', retryAt: 31_000 }).success).toBe(true);
    expect(telegramLogin.safeParse({ step: 'code', via: 'sms', phone: '+9996612345' }).success).toBe(false);
    expect(telegramLogin.safeParse({ step: 'password', hint: 'password: hunter2' }).success).toBe(false);
    expect(telegramLogin.safeParse({ step: 'ready', user: 'Анна' }).success).toBe(true);
  });
  it('takes only answers shaped like a phone, a code or a password', () => {
    expect(telegramAnswer.safeParse({ step: 'phone', phone: '+9996612345' }).success).toBe(true);
    expect(telegramAnswer.safeParse({ step: 'phone', phone: '+7 999 000-00-00' }).success).toBe(false);
    expect(telegramAnswer.safeParse({ step: 'code', code: '22222' }).success).toBe(true);
    expect(telegramAnswer.safeParse({ step: 'code', code: '22222\n' }).success).toBe(false);
    expect(telegramAnswer.safeParse({ step: 'password', password: '' }).success).toBe(false);
  });
  it('keeps chat choices and the cursor bounded', () => {
    expect(telegramChat.safeParse({ id: '-1002001', title: 'Релиз 2.4', kind: 'group' }).success).toBe(true);
    expect(telegramChat.safeParse({ id: '-1002002', title: 'Новости', kind: 'channel' }).success).toBe(false);
    expect(telegramCursor.safeParse({ '5101': '0', '-1002001': '7340032' }).success).toBe(true);
    expect(telegramCursor.safeParse({ '5101': '-1' }).success).toBe(false);
    expect(telegramCursor.safeParse(Object.fromEntries(Array.from({ length: 101 }, (_, i) => [String(i + 1), '0']))).success).toBe(false);
  });
});
