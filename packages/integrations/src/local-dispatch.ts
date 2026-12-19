import { mailPage } from './letters.js';
import { knownReply } from './comm-replies.js';
import { noticeDestination } from './comm-areas.js';
import { createHash } from 'node:crypto';
import { stateRecord } from './local-record.js';
import { emulateReply, initializeLetters, mailDestination } from './local-mail.js';
import { isDeepStrictEqual } from 'node:util';
import { telegramDestination } from './telegram.js';
import { type CommDetail, type CommLimits, runId, commDispatch, commReceipt, type CommDispatch, type CommOutcome, type CommTarget } from '@flow/shared';
import { mattermostPage, mrDestination } from './mattermost.js';

export function recordedDestination(target: CommTarget, item?: CommDetail) {
  const source = item?.posts.findLast(post => !post.self);
  if (item && !source) return false;
  if (target.channel === 'mail') return mailDestination(target) && (!item || knownReply(target,source) ||
    [1,2,3].some(after=>mailPage(after)?.posts.some(post=>isDeepStrictEqual(post,source) && isDeepStrictEqual(post.target,target))));
  if (target.channel==='mattermost' && target.root.startsWith('notice-')) {
    const id = target.root.slice(7);
    return runId.safeParse(id).success && isDeepStrictEqual(noticeDestination(id),target) && (!item || item.runId===id);
  }
  if (target.channel === 'mattermost' && target.root.startsWith('mr-')) {
    const id = target.root.slice(3);
    return runId.safeParse(id).success && isDeepStrictEqual(mrDestination(id,target.sender), target);
  }
  if (target.channel === 'mattermost') return [2,3,4].some(after =>
    mattermostPage(after)?.posts.some(p => isDeepStrictEqual(p.target,target) && (!item || isDeepStrictEqual(p,source)))) ||
      !!source && knownReply(target,source);
  return (!item || !!source) && (telegramDestination(target,undefined,source) || knownReply(target,source));
}
export type LocalTransport = {
  limits?: CommLimits;
  mailbox?: () => void;
  deliver: (job: CommDispatch) => CommOutcome;
  lookup: (job: CommDispatch) => CommOutcome;
};

// A separate simulator ledger survives a crash between provider acceptance and
// the transaction in runtime.db. No raw message body or address in the file.
export function localDispatch(home: string, time: () => number = Date.now): LocalTransport {
  const proof = (job: CommDispatch, at: number) =>
    createHash('sha256').update(JSON.stringify([commDispatch.parse(job),at])).digest('hex');
  function lookup(job: CommDispatch): CommOutcome {
    if (job.target.channel === 'mail') return emulateReply(home, job, false, time);
    try {
      commDispatch.parse(job);
      if (!recordedDestination(job.target)) return 'unknown';
      const raw = stateRecord(home,'comm-receipts',job.operation + '.json').read(512);
      if (!raw) return 'unknown';
      const record = JSON.parse(raw);
      const { hash, at } = record;
      if (Object.keys(record).length !== 2 || hash !== proof(job,at)) return 'unknown';
      const message = 'echo-' + job.operation;
      return commReceipt.parse({ operation: job.operation, digest: job.digest, target: job.target, at, message });
    } catch { return 'unknown'; }
  }
  function deliver(job: CommDispatch): CommOutcome {
    if (!commDispatch.safeParse(job).success) return 'failed';
    if (job.target.channel === 'mail') return emulateReply(home, job, true, time);
    if (!recordedDestination(job.target)) return 'failed';
    try {
      const at = time();
      const result = stateRecord(home, 'comm-receipts', job.operation + '.json').create(JSON.stringify({ hash: proof(job,at), at }));
      return result === 'unknown' ? 'unknown' : lookup(job);
    } catch { return 'unknown'; }
  }
  const limits = { account: { max: 1, windowMs: 60000 }, chat: { max: 1, windowMs: 90000 } };
  return { deliver, lookup, limits, mailbox: () => initializeLetters(home) };
}
