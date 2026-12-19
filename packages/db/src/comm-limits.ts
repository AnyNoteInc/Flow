import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { commLimits, type CommLimits, type CommTarget, type ExecutionMode } from '@flow/shared';

export function communicationLimits(db: Database.Database, owner: string, mode: ExecutionMode) {
  const key = (...fields: string[]) => createHash('sha256').update(JSON.stringify([owner,mode,...fields])).digest('hex');
  const account = (t: CommTarget) => key(t.channel,t.connection);
  function wait(target: CommTarget, limits?: CommLimits, now = Date.now()) {
    if (target.channel !== 'telegram') return 0;
    const rule = commLimits.parse(limits);
    const scope = account(target);
    const chat = key(scope,target.chat);
    const endOfWindow = (policy: CommLimits['chat'], peer?: string) => {
      const extra = peer ? ' AND chat=?' : '';
      const at = db.prepare<unknown[],number>('SELECT ts FROM runtime.comm_attempts WHERE account=? AND ts>?' +
        extra + ' ORDER BY ts DESC LIMIT 1 OFFSET ?').pluck()
        .get(scope,now-policy.windowMs,...(peer ? [peer] : []),policy.max-1);
      return at === undefined ? 0 : at + policy.windowMs;
    };
    const pause = db.prepare<[string],number | null>('SELECT max(retry_at) FROM runtime.comm_attempts WHERE account=?')
      .pluck().get(scope) ?? 0;
    return Math.max(pause > now ? pause : 0,endOfWindow(rule.account),endOfWindow(rule.chat,chat));
  }
  // Run inside the same immediate transaction that marks an approved operation as sending.
  function reserve(target: CommTarget, operation: string, now: number) {
    if (target.channel !== 'telegram') return;
    const scope = account(target);
    db.prepare('INSERT INTO runtime.comm_attempts(operation,account,chat,ts) VALUES(?,?,?,?)')
      .run(operation,scope,key(scope,target.chat),now);
  }
  function pause(operation: string, until: number) {
    const updated = db.prepare('UPDATE runtime.comm_attempts SET retry_at=max(retry_at,?) WHERE operation=?').run(until,operation);
    if (!updated.changes) throw new Error('Unknown attempt');
  }
  return { wait, reserve, pause };
}
