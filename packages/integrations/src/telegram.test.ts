import { expect, it } from 'vitest';
import { telegramDestination,telegramPage,telegramUpdates } from './telegram.js';
import type { TelegramUpdate } from './tdlib.js';

it('scopes edits and tombstones to a chat even when numeric message IDs repeat', () => {
  const first = telegramPage(1)!.posts[0]!;
  const edited = telegramPage(2)!.posts[0]!;
  const other = telegramPage(3)!.posts[0]!;
  expect(first.externalId).toBe(other.externalId);
  expect(first.target).not.toEqual(other.target);
  expect(edited).toMatchObject({ target: first.target, revision: 2, text: 'Когда выйдет релиз 2.4?' });
  expect(telegramPage(2)).toEqual(telegramPage(2));
  const events: TelegramUpdate[] = [...telegramUpdates,
    { _: 'updateDeleteMessages', chat_id: '9101', message_ids: [first.externalId], is_permanent: true },
    telegramUpdates[0]!,telegramUpdates[1]!];
  expect(telegramDestination(first.target)).toBe(true);
  expect(telegramDestination(first.target,telegramUpdates,first)).toBe(false);
  expect(telegramDestination(first.target,telegramUpdates,edited)).toBe(true);
  expect(telegramDestination(first.target,telegramUpdates,{ ...edited,text:'Подмена' })).toBe(false);
  expect(telegramDestination(first.target,events)).toBe(false);
  expect(telegramDestination(other.target,events)).toBe(true);
  expect(telegramPage(5,events)?.posts).toMatchObject([{ kind: 'deleted', revision: 3, target: first.target }]);
  for (const index of [6,7]) expect(telegramPage(index,events)?.posts).toHaveLength(0);
});
it('rejects messages outside the recorded private participants and ignores outgoing echoes', () => {
  const first = telegramUpdates[0]!;
  if (first._ !== 'updateNewMessage') throw new Error('Recording required');
  for (const patch of [{ is_outgoing: true }, { chat_id: 'no-chat' }, { sender_id: { _: 'messageSenderUser' as const, user_id: '888' } }]) {
    const events = [{ ...first, message: { ...first.message, ...patch } }];
    expect(telegramPage(1,events)?.posts).toHaveLength(0);
  }
});

it('accepts only one recorded private recipient and existing reply id', () => {
  const target = telegramPage(2)!.posts[0]!.target;
  if (target.channel !== 'telegram') throw new Error();
  for (const change of [{ chat: '36' },{ peer:'45' },{ replyTo:'666' },{ chat:'9102' },
    { forwardFrom: '9101' },{ chats:['9101','9102'] },{ connection:'work' }]) {
    expect(telegramDestination({ ...target,...change })).toBe(false);
  }
});
