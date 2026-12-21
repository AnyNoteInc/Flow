import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { digest, remoteToolName, sourceKey, sourceRef, type SourceRef } from '@flow/shared';

type SourceKind = 'mcp' | 'profile' | 'skill' | 'package' | 'process';
type RecordRow = { path: string; revision: number; digest: string; status: string; inventory: string | null; saved_hash: string | null };
const fingerprint = (text: string) => createHash('sha256').update(text).digest('hex');
const tools = remoteToolName.array().max(24);

export function confirmations(db: Database.Database, mode: string, account: string, kind: SourceKind, context?: string) {
  const origin = 'trust/' + kind + '/' + fingerprint(mode + '/' + digest.parse(account) + (context ? '/' + sourceKey.parse(context) : '')) + '/';
  const bindInventory = kind === 'mcp' && context === 'read-only';
  const key = (path: string) => origin + sourceKey.parse(path);
  function read(path: string) {
    const row = db.prepare<[string, string], RecordRow>(
      'SELECT path,revision,digest,status,inventory,saved_hash FROM config_index WHERE origin=? AND path=?').get(origin, key(path));
    if (!row) return;
    const revision = row.revision;
    const inventory = row.inventory ? tools.parse(JSON.parse(row.inventory)) : null;
    // A live approval binds the actual upstream IDs and parameter contracts,
    // including punctuation and case that cannot be represented in a tool alias.
    const contents = fingerprint(JSON.stringify(bindInventory ? [row.digest, inventory, row.saved_hash] : [row.digest, inventory]));
    const approved = row.status === 'approved' && !!db.prepare(`SELECT 1 FROM trust
      WHERE path=? AND digest=? AND source_revision=? AND inventory_digest=?`)
      .get(row.path, row.digest, revision, contents);
    return { ref: sourceRef.parse({ path, revision, digest: contents }), inventory, approved,
      saved: row.saved_hash ? digest.parse(row.saved_hash) : undefined, active: row.status !== 'inactive', revoked: row.status === 'revoked' };
  }
  function observe(input: { path: string; digest: string }[]) {
    const observed = new Map(input.map(item => [key(item.path), digest.parse(item.digest)]));
    if (observed.size !== input.length) throw new Error('Duplicate source');
    return db.transaction(() => {
      const current = db.prepare<[string], RecordRow>('SELECT * FROM config_index WHERE origin=?').all(origin);
      const replace = db.prepare(`INSERT INTO config_index(path,origin,digest,status,revision) VALUES(?,?,?,'pending',1)
        ON CONFLICT(path) DO UPDATE SET digest=excluded.digest,status='pending',revision=config_index.revision+1,inventory=NULL
        WHERE config_index.origin=excluded.origin`);
      const remove = db.prepare('DELETE FROM trust WHERE path=?');
      for (const row of current) {
        if (observed.get(row.path) === row.digest && row.status !== 'inactive') observed.delete(row.path);
        else if (!observed.has(row.path) && row.status !== 'inactive') {
          // Keep the last valid fingerprint for diagnostics. Never keep its grant.
          remove.run(row.path);
          db.prepare("UPDATE config_index SET status='inactive',revision=revision+1 WHERE path=?").run(row.path);
        }
      }
      for (const [path, hash] of observed) {
        remove.run(path);
        if (!replace.run(path, origin, hash).changes) throw new Error('Invalid source origin');
      }
    }).immediate();
  }
  function decide(raw: SourceRef, action: 'approve' | 'revoke' | 'inspect' | 'discover', inventory?: string[], saved?: string) {
    const ref = sourceRef.parse(raw);
    return db.transaction(() => {
      const entry = read(ref.path);
      if (!entry?.active || ref.digest !== entry.ref.digest || ref.revision !== entry.ref.revision)
        throw new Error('Outdated review');
      const path = key(ref.path);
      const now = Date.now();
      const status = action === 'revoke' ? 'revoked' : action === 'approve' ? 'approved' : 'pending';
      if (bindInventory && action === 'discover' && !saved) throw new Error('Missing inventory digest');
      if (saved && !(kind === 'profile' && action === 'approve' || bindInventory && action === 'discover')) throw new Error('Unexpected snapshot');
      const reset = bindInventory && action === 'inspect';
      const list = reset ? null : action === 'discover' ? tools.parse(inventory) : entry.inventory;
      db.prepare('DELETE FROM trust WHERE path=?').run(path);
      db.prepare('UPDATE config_index SET status=?,revision=revision+1,inventory=?,saved_hash=? WHERE path=?')
        .run(status, list && JSON.stringify(list), saved ? digest.parse(saved) : reset ? null : entry.saved ?? null, path);
      if (action === 'approve') db.prepare(`INSERT INTO trust(path,digest,approved_at,inventory_digest,source_revision)
        SELECT path,digest,?,?,revision FROM config_index WHERE path=?`).run(now, ref.digest, path);
      db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'user',?,?,?)")
        .run(now, kind + '.' + action, fingerprint(path), JSON.stringify([ref.digest, ref.revision]));
    }).immediate();
  }
  return { observe, read, decide };
}
