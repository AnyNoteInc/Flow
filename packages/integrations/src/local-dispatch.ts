import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { runId, commDispatch, commReceipt, type CommDispatch, type CommOutcome, type CommTarget } from '@flow/shared';
import { mattermostPage, mrDestination } from './mattermost.js';

export function recordedDestination(target: CommTarget) {
  if (target.channel === 'mattermost' && target.root.startsWith('mr-')) {
    const id = target.root.slice(3);
    return runId.safeParse(id).success && isDeepStrictEqual(mrDestination(id,target.sender), target);
  }
  if (target.channel === 'mattermost') return [2,3,4].some(after =>
    mattermostPage(after)?.posts.some(p => isDeepStrictEqual(p.target, target)));
  return false;
}
export type LocalTransport = {
  deliver: (job: CommDispatch) => CommOutcome;
  lookup: (job: CommDispatch) => CommOutcome;
};

// A separate simulator ledger survives a crash between provider acceptance and
// the transaction in runtime.db. No raw message body or address in the file.
export function localDispatch(home: string, time: () => number = Date.now): LocalTransport {
  function location(job: CommDispatch) {
    commDispatch.parse(job);
    if (!recordedDestination(job.target)) throw new Error('Unsupported destination');
    const state = join(home,'state');
    const root = join(state,'comm-receipts');
    if (!lstatSync(home).isDirectory() || !lstatSync(state).isDirectory()) throw new Error('Unexpected state path');
    try { mkdirSync(root, { mode: 0o700 }); }
    catch { if (!lstatSync(root).isDirectory()) throw new Error('Invalid simulator folder'); }
    return join(root,job.operation + '.json');
  }
  const proof = (job: CommDispatch, at: number) =>
    createHash('sha256').update(JSON.stringify([commDispatch.parse(job),at])).digest('hex');
  function lookup(job: CommDispatch): CommOutcome {
    try {
      const path = location(job);
      if (!lstatSync(path).isFile()) return 'unknown';
      const file = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const stats = fstatSync(file);
        if (!stats.isFile() || stats.nlink !== 1 || stats.size > 512) return 'unknown';
        const record = JSON.parse(readFileSync(file,'utf8'));
        const { hash, at } = record;
        if (Object.keys(record).length !== 2 || hash !== proof(job,at)) return 'unknown';
        const message = 'echo-' + job.operation;
        return commReceipt.parse({ operation: job.operation, digest: job.digest, target: job.target, at, message });
      } finally { closeSync(file); }
    } catch { return 'unknown'; }
  }
  function deliver(job: CommDispatch): CommOutcome {
    if (!recordedDestination(job.target)) return 'failed';
    let file: number;
    try { file = openSync(location(job),'wx',0o600); }
    catch (e) { return (e as NodeJS.ErrnoException).code === 'EEXIST' ? lookup(job) : 'unknown'; }
    try {
      try {
        const at = time();
        writeFileSync(file,JSON.stringify({ hash: proof(job,at), at }));
        fsyncSync(file);
      } finally { closeSync(file); }
    } catch { return 'unknown'; }
    return lookup(job);
  }
  return { deliver, lookup };
}
