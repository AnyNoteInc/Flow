import type Database from 'better-sqlite3';
import { commRules, defaultCommRules, type CommRules, type ExecutionMode } from '@flow/shared';

export function communicationPolicy(db: Database.Database, owner: string, mode: ExecutionMode) {
  function plan() {
    const row = db.prepare<[string,string],{ settings: string; next_at: number | null }>(
      'SELECT settings,next_at FROM comm_rules WHERE owner=? AND mode=?').get(owner,mode);
    return { rules: row ? commRules.parse(JSON.parse(row.settings)) : { ...defaultCommRules }, next:row?.next_at ?? null };
  }
  function save(input: CommRules, next: number | null, now = Date.now()) {
    const rule = commRules.parse(input);
    return db.transaction(() => {
      const previous = plan();
      if (previous.rules.revision !== rule.revision || rule.daily !== (next !== null) ||
          next !== null && (!Number.isSafeInteger(next) || next <= now)) throw new Error('Invalid settings');
      const updated = commRules.parse({ ...rule,revision:rule.revision+1 });
      const preserve = rule.daily && previous.rules.daily && rule.timeZone === previous.rules.timeZone;
      db.prepare(`INSERT INTO comm_rules(owner,mode,settings,next_at) VALUES(?,?,?,?)
        ON CONFLICT(owner,mode) DO UPDATE SET settings=excluded.settings,next_at=excluded.next_at`)
        .run(owner,mode,JSON.stringify(updated),preserve ? previous.next : next);
      if (!preserve) db.prepare('DELETE FROM runtime.comm_roundups WHERE owner=? AND mode=?').run(owner,mode);
      db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'user','comm.rules',?,?)")
        .run(now,owner,JSON.stringify([updated.revision,rule.review,rule.draftStatus,rule.daily]));
    }).immediate();
  }
  function record(due: number,next: number,refs: string[]) {
    return db.transaction(() => {
      if (!Number.isSafeInteger(next) || next <= due || refs.length > 50 || plan().next !== due)
        throw new Error('Changed plan');
      db.prepare(`INSERT INTO runtime.comm_roundups(owner,mode,at,refs) VALUES(?,?,?,?)
        ON CONFLICT(owner,mode) DO UPDATE SET at=excluded.at,refs=excluded.refs`).run(owner,mode,due,JSON.stringify(refs));
      db.prepare('UPDATE comm_rules SET next_at=? WHERE owner=? AND mode=? AND next_at=?').run(next,owner,mode,due);
    }).immediate();
  }
  function latest() {
    return db.prepare<[string,string],{at:number;refs:string}>(
      'SELECT at,refs FROM runtime.comm_roundups WHERE owner=? AND mode=?').get(owner,mode);
  }
  return { plan,save,record,latest };
}
