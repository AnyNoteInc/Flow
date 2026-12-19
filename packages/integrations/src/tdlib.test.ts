import { expect, it, vi } from 'vitest';
import { recordedTdl, tdlibProbe, type TelegramMessage } from './tdlib.js';
import { mailPage } from './letters.js';
import { mattermostPage } from './mattermost.js';

it('keeps native code and login unavailable while the other feeds work', () => {
  for (const pin of ['TODO','fixture']) {
    expect(tdlibProbe(pin,null,null,false)).toEqual({ native: false, login: false, reason: pin === 'TODO' ? 'unpinned' : 'missing' });
    expect(mailPage(1)?.posts).toHaveLength(1);
    expect(mattermostPage(2)?.posts).toHaveLength(1);
  }
});
it('replays a private chat update, reads only recorded history and releases the listener on close', async () => {
  const message: TelegramMessage = { _: 'message', id: '11', chat_id: '20', date: 25, is_outgoing: false,
    sender_id: { _: 'messageSenderUser', user_id: '2' },
    content: { _: 'messageText', text: { _: 'formattedText', text: 'Когда будет готово?' } } };
  const update = { _: 'updateNewMessage', message } as const;
  const { client,advance } = recordedTdl([update,update]);
  const receive = vi.fn();
  client.on('update',receive);
  expect(advance()).toBe(true);
  const request = { _: 'getChatHistory' as const, chat_id: '20', limit: 5 };
  expect((await client.invoke(request)).messages).toEqual([message]);
  expect((await client.invoke({ ...request, chat_id: '21' })).messages).toHaveLength(0);
  await client.close();
  expect(() => advance()).toThrow();
  await expect(client.invoke(request)).rejects.toThrow();
  expect(receive).toHaveBeenCalledOnce();
});
