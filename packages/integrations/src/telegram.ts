import { isDeepStrictEqual } from 'node:util';
import { commPost, type CommPost, type CommTarget } from '@flow/shared';
import { recordedTdl, type TelegramMessage, type TelegramUpdate } from './tdlib.js';
import { postTime, type CommPage } from './mattermost.js';

export const telegram = { channel: 'telegram', connection: 'tg-personal' } as const;
const peers = new Map([
  ['9101',{ user: '5101', name: 'Мария', subject: 'Релиз 2.4' }],
  ['9102',{ user: '5102', name: 'Денис', subject: 'Встреча на выходных' }],
  ['9103',{ user: '5103', name: 'Елена', subject: 'Помощь с настройкой' }],
]);
const content = (text: string): TelegramMessage['content'] =>
  ({ _: 'messageText', text: { _: 'formattedText', text } });
function incoming(chat: string, id: string, text: string, minute: number): TelegramMessage {
  const peer = peers.get(chat)!;
  return { _: 'message', id, chat_id: chat, date: postTime/1000 + minute*60, is_outgoing: false,
    sender_id: { _: 'messageSenderUser', user_id: peer.user }, content: content(text) };
}
export const telegramUpdates: readonly TelegramUpdate[] = [
  { _: 'updateNewMessage', message: incoming('9101','7864320','Когда выйдет релиз?',21) },
  { _: 'updateMessageContent', chat_id: '9101',message_id: '7864320',new_content: content('Когда выйдет релиз 2.4?') },
  { _: 'updateNewMessage', message: incoming('9102','7864320','Перенесём встречу на субботу?',22) },
  { _: 'updateNewMessage', message: incoming('9103','8388608','Спасибо за помощь!',23) },
];

export function telegramPage(after: number, recording = telegramUpdates): CommPage | undefined {
  if (after === 0) return { baseline: true, next: 1, posts: [] };
  if (after > recording.length) return;
  const messages = new Map<string,CommPost>();
  const { client, advance } = recordedTdl(recording);
  let posts: CommPost[] = [];
  function remember(post: CommPost) {
    if (post.target.channel !== 'telegram') throw new Error('Wrong channel');
    const key = post.target.chat + ':' + post.externalId;
    const previous = messages.get(key);
    if (previous?.kind === 'deleted' || previous && previous.revision >= post.revision) return;
    messages.set(key,post);
    posts.push(post);
  }
  client.on('update',update => {
    posts = [];
    if (update._ === 'updateNewMessage') {
      const m = update.message;
      const peer = peers.get(m.chat_id);
      if (!peer || m.sender_id._ !== 'messageSenderUser' || m.sender_id.user_id !== peer.user ||
          m.is_outgoing || m.content._ !== 'messageText') return;
      const target = { ...telegram, chat: m.chat_id, peer: peer.user, replyTo: m.id };
      remember(commPost.parse({ target, externalId: m.id, author: peer.name, actor: 'tg-' + peer.user, subject: peer.subject,
        kind: 'message', at: m.date*1000, text: m.content.text.text, revision: 1, self: false }));
    } else if (update._ === 'updateMessageContent') {
      const prior = messages.get(update.chat_id + ':' + update.message_id);
      if (!prior || prior.text === update.new_content.text.text) return;
      remember(commPost.parse({ ...prior, revision: prior.revision + 1, text: update.new_content.text.text }));
    } else if (update.is_permanent) {
      for (const id of update.message_ids) {
        const prior = messages.get(update.chat_id + ':' + id);
        if (prior) remember(commPost.parse({ ...prior, kind: 'deleted', text: 'Сообщение удалено', revision: prior.revision + 1 }));
      }
    }
  });
  try {
    for (let position = 0; position < after; position++) advance();
    return { next: after+1, posts, baseline: false };
  } finally { void client.close(); }
}

export function telegramDestination(target: CommTarget, recording = telegramUpdates, source?: CommPost) {
  if (target.channel !== 'telegram') return false;
  let latest: CommPost | undefined;
  for (let i = 1; i <= recording.length; i++) {
    for (const post of telegramPage(i,recording)!.posts) {
      if (isDeepStrictEqual(post.target, target)) latest = post;
    }
  }
  return !!latest && !latest.self && latest.kind === 'message' && latest.actor === 'tg-' + target.peer &&
    (!source || isDeepStrictEqual(latest,source));
}
