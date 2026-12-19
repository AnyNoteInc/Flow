import { isDeepStrictEqual } from 'node:util';
import type { CommBatch, CommChannel } from '@flow/shared';
import { mattermost, mattermostPage, type CommPage } from './mattermost.js';

export const subscriptions: readonly { channel: CommChannel; connection: string }[] = [mattermost];

export function commPage(channel: CommChannel, connection: string, after: number): CommPage | undefined {
  if (channel === mattermost.channel && connection === mattermost.connection) return mattermostPage(after);
  throw new Error('Unknown local subscription');
}
// Verify against the pinned recording in the core before advancing that owner's cursor.
export function matchesCommPage(batch: CommBatch) {
  const { channel, connection, after, next, baseline, posts } = batch;
  return isDeepStrictEqual(commPage(channel, connection, after), { next, baseline, posts });
}
