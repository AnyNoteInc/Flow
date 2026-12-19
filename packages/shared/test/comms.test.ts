import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  commPost, commAnalysis, commCommand, commUpdate, commDetail, commText, sourceKind, summaryGraph, requests, events,
} from '../src/index.js';

const id = randomUUID();
const ref = { id, version: 1, digest: 'a'.repeat(64) };
const subscription = randomUUID();
const channel = 'mattermost';
const sam = 'sam@example.invalid';
const connection = 'team';
const stamps = { channel, connection, subscription };
const rpc = { jsonrpc: '2.0', id };
const target = { channel, connection, room: 'support', root: '17', sender: 'user', space: 'channel' };
const post = { externalId: '34', at: 456, target, self: false, actor: 'sam', author: 'Саша',
  kind: 'message', revision: 1, subject: 'Срок проверки', text: 'Когда проверка?' };
const batch = { ...stamps, batch: randomUUID(), after: 0, next: 8, posts: [post], baseline: true };

it('validates each reply target and its source message', () => {
  for (const dest of [target, { channel: 'telegram', connection, chat: '317', peer: '42', replyTo: '34' },
    { channel: 'mail', connection, mailbox: 'me@demo.invalid', recipient: sam, subject: post.subject, from: sam,
      chain: '11', parent: '34', references: ['11'] }]) {
    expect(commPost.parse({ ...post, target: dest }).target).toEqual(dest);
    for (const patch of [{ connection: '../user' }, { replyTo: '35' }, { recipient: 'one@demo.invalid\r\nCc: two@demo.invalid' },
      { server: 'https://other.invalid' }, { channel: dest.channel === 'mail' ? 'mattermost' : 'mail' }])
      expect(commPost.safeParse({ ...post, target: { ...dest, ...patch } }).success).toBe(false);
  }
  expect(commAnalysis.safeParse({ group: 'draft', urgent: false, reason: 'Вопрос' }).success).toBe(false);
  expect(commAnalysis.safeParse({ group: 'manual', urgent: false, reason: 'Спросить', draft: 'Есть' }).success).toBe(false);
  const details = { ...ref, channel, status: 'manual', at: post.at, author: post.author, subject: post.subject,
    urgent: false, excerpt: post.text, posts: [post], source: ref.digest, target };
  expect(commDetail.parse(details)).toEqual(details);
  expect(commDetail.safeParse({ ...details, channel: 'mail' }).success).toBe(false);
  expect(commDetail.safeParse({ ...details, status: 'sent' }).success).toBe(false);
  const sent = { ...details, status: 'sent', operation: id, approvedDigest: ref.digest,
    receipt: { operation: id, target, at: post.at, message: '35', digest: ref.digest } };
  expect(commDetail.parse(sent)).toEqual(sent);
  expect(commDetail.safeParse({ ...sent, receipt: { ...sent.receipt, digest: 'b'.repeat(64) } }).success).toBe(false);
  expect(commDetail.safeParse({ ...details, posts: [post, { ...post, target: { ...target, root: '18' } }] }).success).toBe(false);
});
it('binds a notification to the active subscription type and checks bounded batches', () => {
  const subscribe = { ...rpc, method: 'comms.subscribe', params: { ...stamps, after: 0 } };
  expect(commCommand.parse(subscribe)).toEqual(subscribe);
  expect(commCommand.safeParse({ ...subscribe, params: { ...subscribe.params, url: 'file:///tmp' } }).success).toBe(false);
  const notice = { jsonrpc: '2.0', method: 'comms.batch', params: batch };
  expect(commUpdate.parse(notice)).toEqual(notice);
  for (const patch of [{ connection: 'wrong' }, { channel: 'telegram' }, { posts: Array(51).fill(post) },
    { after: -1 }, { next: 0 }, { subscription: 'old' }, { owner: id }])
    expect(commUpdate.safeParse({ ...notice, params: { ...batch, ...patch } }).success).toBe(false);
  expect(commCommand.parse({ ...rpc, method: 'comms.ack', params: { ...stamps, batch: batch.batch, next: 8 } }).id).toBe(id);
  expect(commCommand.parse({ ...rpc, method: 'comms.close', params: stamps }).id).toBe(id);
});
it('limits renderer input to versioned decisions without outgoing envelopes', () => {
  const args = requests['inbox.decideMessage'].args;
  const approve = { ...ref, decision: 'approve' };
  const input = (patch: object) => [{ generation: 0, input: { ...approve, ...patch } }];
  expect(args.parse(input({}))).toEqual(input({}));
  expect(args.safeParse(input({ decision: 'edit', text: 'Готово' })).success).toBe(true);
  for (const patch of [{ target }, { owner: ref.digest }, { sender: 'bot' }, { text: 'Другое' }, { operation: id },
    { decision: 'send' }, { digest: '' }, { version: 0 }, { decision: 'edit', text: '   ' }])
    expect(args.safeParse(input(patch)).success).toBe(false);
  expect(events['comms.changed'].safeParse(post).success).toBe(false);
  expect(requests['comms.list'].args.safeParse([{ generation: 1, before: 'bad' }]).success).toBe(false);
  for (const text of ['a'.repeat(4001), 'password=hidden', 'привет\u202e', 'данные%3Fapi-key%3Dhidden'])
    expect(commText.safeParse(text).success).toBe(false);
});
it('keeps historical source and draft shapes independent of subscriptions', () => {
  expect(sourceKind.options).toEqual(['sentry','jira','gitlab']);
  expect(summaryGraph('morning', 'billing', 'dev').nodes.at(-1)?.type).toBe('draft');
});
