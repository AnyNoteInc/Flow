import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { digest, teamAction, teamRef, teamView, type TeamAction } from '@flow/shared';

const state = teamView.pick({ name: true, revision: true, digest: true, state: true, active: true, previous: true })
  .extend({ selected: teamRef.shape.revision });

export function teamPackages(db: Database.Database, mode: string, actor: string) {
  const owner = digest.parse(actor);
  const hashKey = (values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
  const key = (name: string) => 'team/' + hashKey([owner, mode, name]);
  function all() {
    return db.prepare(`SELECT name,revision,fingerprint AS digest,state,active,previous,selected_revision AS selected
      FROM team_packages WHERE owner=? AND mode=? AND state<>'missing' ORDER BY name`).all(owner, mode)
      .map(row => state.parse(row)).map(row => {
        if (!row.active || db.prepare('SELECT 1 FROM trust WHERE path=? AND digest=? AND source_revision=? AND inventory_digest=?')
          .get(key(row.name), row.active, row.selected, hashKey([row.active, row.previous]))) return row;
        return { ...row, active: null, previous: null, state: 'revoked' as const };
      });
  }
  function observe(items: { name: string; digest: string }[], unreadable = new Set<string>()) {
    return db.transaction(() => {
      const names = new Set(items.map(item => item.name));
      if (names.size !== items.length || items.length > 24) throw new Error('Invalid package list');
      for (const row of all()) if (!names.has(row.name) && !unreadable.has(row.name)) {
        db.prepare('DELETE FROM trust WHERE path=?').run(key(row.name));
        db.prepare(`UPDATE team_packages SET state='missing', active=NULL, previous=NULL, revision=revision+1
          WHERE owner=? AND mode=? AND name=?`).run(owner, mode, row.name);
      }
      for (const row of items) {
        const ref = teamRef.parse({ name: row.name, digest: row.digest, revision: 1 });
        db.prepare(`INSERT INTO team_packages(owner,mode,name,fingerprint,state,revision) VALUES(?,?,?,?,'pending',1)
          ON CONFLICT(owner,mode,name) DO UPDATE SET state=CASE WHEN active=excluded.fingerprint THEN 'approved' ELSE 'pending' END,fingerprint=excluded.fingerprint,revision=revision+1
          WHERE state='missing' OR fingerprint<>excluded.fingerprint`).run(owner, mode, ref.name, ref.digest);
      }
      return all();
    }).immediate();
  }
  function decide(input: TeamAction) {
    const { name, revision, decision, digest: hash } = teamAction.parse(input);
    db.transaction(() => {
      const row = all().find(entry => entry.name === name);
      if (!row || row.revision !== revision || row.digest !== hash) throw new Error('Changed package');
      if (decision === 'approve' && row.active !== hash) {
        row.previous = row.active;
        row.active = hash;
        row.state = 'approved';
      } else if (decision === 'reject' && row.state === 'pending') {
        row.state = 'rejected';
      } else if (decision === 'revoke' && row.active) {
        row.state = 'revoked';
        row.previous = row.active = null;
      } else if (decision === 'rollback' && row.previous) {
        [row.previous, row.active] = [row.active, row.previous];
        row.state = row.active === hash ? 'approved' : 'rejected';
      } else throw new Error('Unavailable package version');
      const selected = decision === 'reject' ? row.selected : revision + 1;
      db.prepare(`UPDATE team_packages SET state=?,revision=revision+1,active=?,previous=?,selected_revision=?
        WHERE owner=? AND mode=? AND name=? AND revision=?`)
        .run(row.state, row.active, row.previous, selected, owner, mode, name, revision);
      if (decision !== 'reject') {
        db.prepare('DELETE FROM trust WHERE path=?').run(key(name));
        if (row.active) db.prepare('INSERT INTO trust(path,digest,approved_at,source_revision,inventory_digest) VALUES(?,?,?,?,?)')
          .run(key(name), row.active, Date.now(), selected, hashKey([row.active, row.previous]));
      }
      db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'user',?,?,?)")
        .run(Date.now(), 'package.' + decision, name, JSON.stringify([revision, hash, row.active]));
    }).immediate();
  }
  return { all, observe, decide };
}
