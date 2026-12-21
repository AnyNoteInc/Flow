import { expect, it } from 'vitest';
import { companyArea, companyAreas, telegramConnection, type CommPost, type ServiceConnection } from '../src/index.js';

const exchange = { kind: 'exchange', name: 'corp-mail', ews: 'https://mail.corp.test/EWS/Exchange.asmx', mailbox: 'anna@corp.example',
  auth: { scheme: 'negotiate' } } as ServiceConnection;
const telegram = { kind: 'telegram', name: 'tg-work', apiId: 1, apiHash: '${secret:company.tg-work.apiHash}', chats: ['5101', '-1002001'], titles: { '5101': 'Мария' } } as ServiceConnection;
const all = [exchange, telegram];
const chat = (scope: string, connection = 'tg-work') => ({ kind: 'message', source: 'telegram', connection, scope }) as const;
const post = (target: object) => ({ target }) as CommPost;
const message = (id: string, connection = 'tg-work') => post({ channel: 'telegram', connection, chat: id, peer: '5101', parent: '1' });

it('lists the inbox and every chosen chat, and knows them again', () => {
  const areas = companyAreas(all);
  expect(areas.map(area => area.title)).toEqual(['Входящие anna@corp.example', 'Мария', 'Чат -1002001']);
  for (const { trigger } of areas) expect(companyArea(all, trigger)).toBe(true);
  expect(companyArea([exchange], areas[1]!.trigger)).toBe(false);
  expect(companyArea(all, chat('chat77'))).toBe(false);
  expect(companyArea(all, { ...chat('inbox', 'corp-mail') })).toBe(false);
});

it('takes a message only from the chat or mailbox of the source', () => {
  expect(companyArea(all, chat('chat5101'), message('5101'))).toBe(true);
  expect(companyArea(all, chat('chat5101'), message('-1002001'))).toBe(false);
  expect(companyArea(all, chat('chat5101'), message('5101', 'tg-other'))).toBe(false);
  const inbox = { kind: 'message', source: 'mail', connection: 'corp-mail', scope: 'inbox' } as const;
  const letter = (mailbox: string) => post({ channel: 'mail', connection: 'corp-mail', mailbox });
  expect(companyArea(all, inbox, letter('anna@corp.example'))).toBe(true);
  expect(companyArea(all, inbox, letter('boris@corp.example'))).toBe(false);
});

it('keeps titles only for chosen chats', () => {
  expect(telegramConnection.safeParse(telegram).success).toBe(true);
  expect(telegramConnection.safeParse({ ...telegram, titles: { '9': 'Чужой' } }).success).toBe(false);
});
