import { commPost, type CommPost } from '@flow/shared';

export const mattermost = { channel: 'mattermost', connection: 'mm-personal' } as const;
export const postTime = Date.UTC(2026, 11, 18, 6);
const posts = [
  { id: 'm01', root: '', room: 'pay-dev', user: 'oleg', body: 'Проверяем оплату заказа.' },
  { id: 'm02', root: 'm01', room: 'pay-dev', user: 'oleg', body: 'Исправили повторную оплату PAY-241?', mention: true },
  { id: 'm03', root: '', room: 'on-call', user: 'anna', body: 'Кто возьмёт дежурство?' },
  { id: 'm04', root: '', room: 'ci', user: 'build', body: 'Сборка прошла' },
];
const names = new Map([['oleg','Олег'],['anna','Анна'],['build','Сборка проекта'],['me','Вы']]);
const rooms = new Map([['pay-dev','Повторная оплата'],['on-call','Дежурство'],['ci','Уведомления CI']]);

// No socket or provider URL. Both API paths deliver the same recorded wire format.
type WirePost = typeof posts[number] & { seq: number };
export interface MattermostApi {
  page(path: '/api/v4/posts', after: number): WirePost[];
  socket(path: '/api/v4/websocket', after: number): { event: 'posted'; data: WirePost } | null;
}
export function sampleMattermost(): MattermostApi {
  const history = posts.map((post, i) => ({ ...post, seq: i + 2 }));
  return {
    page(path, after) {
      if (path !== '/api/v4/posts') throw new Error('Unsupported resource');
      // The recovery page overlaps the last acknowledged websocket message.
      return history.filter(item => item.seq >= after).slice(0, 2);
    },
    socket(path, after) {
      if (path !== '/api/v4/websocket') throw new Error('Unsupported stream');
      const data = history.find(item => item.seq === after + 1);
      return !data || data.seq === 4 ? null : { event: 'posted', data };
    },
  };
}
function normalize(item: WirePost) {
  if (!rooms.has(item.room) || !names.has(item.user)) throw new Error('Outside the selected rooms');
  return commPost.parse({
    target: { ...mattermost, room: item.room, root: item.root || item.id, sender: 'user',
      space: item.room === 'on-call' ? 'direct' : 'channel' },
    externalId: item.id, at: postTime + item.seq * 60000, author: names.get(item.user), actor: item.user,
    revision: 1, subject: rooms.get(item.room), text: item.body, self: item.user === 'me', kind: item.mention ? 'mention' : 'message',
  });
}
export type CommPage = { next: number; baseline: boolean; posts: CommPost[] };
export function mattermostPage(after: number, api: MattermostApi = sampleMattermost()): CommPage | undefined {
  if (after === 0) {
    const first = api.page('/api/v4/posts', 0)[0];
    if (first?.seq !== 2) throw new Error('Missing history');
    return { next: first.seq, posts: [normalize(first)], baseline: true };
  }
  const frame = api.socket('/api/v4/websocket', after);
  const items = frame?.event === 'posted' && frame.data.seq === after + 1 ? [frame.data] :
    api.page('/api/v4/posts', after).filter(item => item.seq > after);
  if (!items.length) return;
  if (items.some((item, i) => item.seq !== after + i + 1)) throw new Error('Non-contiguous stream');
  return { next: after + items.length, posts: items.map(normalize), baseline: false };
}

export const noticeBot = { channel: 'mattermost', connection: 'mm-notices' } as const;
export function mrDestination(id: string, sender: 'user' | 'bot') {
  return { ...sender === 'user' ? mattermost : noticeBot, sender, room: 'pay-dev', root: 'mr-' + id, space: 'channel' } as const;
}
