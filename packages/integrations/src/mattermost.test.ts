import { expect, it, vi } from 'vitest';
import { mattermostPage, sampleMattermost, mattermost } from './mattermost.js';
import { commPage } from './comm-feed.js';

it('reads the baseline once and recovers a dropped frame with an overlapping REST page', () => {
  const api = sampleMattermost();
  const page = vi.spyOn(api, 'page');
  const socket = vi.spyOn(api, 'socket');
  let after = 0;
  const received = [];
  for (;;) {
    const next = mattermostPage(after, api);
    if (!next) break;
    expect(next.baseline).toBe(after === 0);
    received.push(...next.posts);
    after = next.next;
  }
  expect(page).toHaveBeenCalledWith('/api/v4/posts', 3);
  expect(socket).toHaveBeenCalledWith('/api/v4/websocket', 3);
  expect(received.map(item => item.externalId)).toEqual(['m01','m02','m03','m04']);
  expect(received[0]!.target).toEqual(received[1]!.target);
  expect(received[2]!.target).toMatchObject({ space: 'direct' });
});
it('rejects missing sequence numbers, foreign rooms and connections, and marks self posts', () => {
  const api = sampleMattermost();
  const data = api.socket('/api/v4/websocket', 2)!.data;
  expect(() => commPage(mattermost.channel, 'unknown', 0)).toThrow();
  expect(() => mattermostPage(2, { ...api, socket: () => null, page: () => [{ ...data, seq: 5 }] })).toThrow();
  const modified = (changes: Partial<typeof data>) => mattermostPage(2, {
    ...api, socket: () => ({ event: 'posted', data: { ...data, ...changes } }),
  });
  expect(() => modified({ room: 'unknown' })).toThrow();
  expect(modified({ user: 'me' })!.posts[0]!.self).toBe(true);
});
