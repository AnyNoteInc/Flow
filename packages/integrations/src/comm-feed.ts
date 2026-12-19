import { isDeepStrictEqual } from 'node:util';
import type { CommBatch, CommChannel } from '@flow/shared';
import { telegram, telegramPage } from './telegram.js';
import { mailbox, mailPage } from './letters.js';
import { noticeBot,mattermost, mattermostPage, type CommPage } from './mattermost.js';

export const subscriptions: readonly { channel: CommChannel; connection: string }[] = [mattermost, mailbox, telegram];

export function commPage(channel: CommChannel, connection: string, after: number): CommPage | undefined {
  if (channel === telegram.channel && connection === telegram.connection) return telegramPage(after);
  if (channel === mailbox.channel && connection === mailbox.connection) return mailPage(after);
  if (channel === mattermost.channel && connection === mattermost.connection) return mattermostPage(after);
  throw new Error('Unknown local subscription');
}
// Verify against the pinned recording in the core before advancing that owner's cursor.
export function matchesCommPage(batch: CommBatch) {
  const { channel, connection, after, next, baseline, posts } = batch;
  return isDeepStrictEqual(commPage(channel, connection, after), { next, baseline, posts });
}

export const communicationDirectory = [
  { ...mattermost, purpose:'personal', scope:['#pay-dev', 'Дежурство', 'Уведомления CI'] },
  { ...mailbox, purpose:'personal', scope:['Входящие учебного ящика'] },
  { ...telegram, purpose:'personal', scope:['Три учебных личных диалога'] },
  { ...noticeBot, purpose:'notices', scope:['Только уведомления в #pay-dev'] },
] as const;
