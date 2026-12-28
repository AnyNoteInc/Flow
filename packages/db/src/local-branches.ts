import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  branchPush, branchPushCard, digest, localBranchId, localCommitId, localBranchName, localFolderId, maxLocalBranches, savedCommand,
  type BranchPush, type BranchPushCard, type RepositoryCommands,
} from '@flow/shared';

export interface LocalRepositoryRow { id: string; folder: string; place: string; perimeter: boolean; commands: RepositoryCommands }
export interface LocalBranchRow {
  id: string; repository: string; name: string; base: string;
  /** The remote that has the base, when the person's repository has no such branch of its own. */
  remote: string | null; createdAt: number; pushedCommit: string | null; pushedAt: number | null;
}
const placeOk = (place: string) => place.length <= 4096 && !place.startsWith('/') && !place.split('/').includes('..');
const fingerprint = (push: BranchPush) => createHash('sha256').update(JSON.stringify(branchPush.parse(push))).digest('hex');

/**
 * S7-11: the repositories of the person's folders Flow keeps a clone of, their branches and the pushes that wait in
 * «Входящие». The audit names them by id: their places and names are the person's.
 */
export function localBranchStore(db: Database.Database, mode: string) {
  const audit = (action: string, target: string, fields: unknown[], actor = 'user') =>
    db.prepare('INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,?,?,?)').run(Date.now(), actor, action, target, JSON.stringify(fields));
  const saved = (text: unknown) => { const command = savedCommand.safeParse(text); return command.success ? command.data : null; };
  const repository = (row: { id: string; folder: string; place: string; perimeter: number; setup_command: unknown; build_command: unknown; test_command: unknown } | undefined):
    LocalRepositoryRow | undefined => row && placeOk(row.place) ? { id: row.id, folder: row.folder, place: row.place, perimeter: row.perimeter !== 0,
    commands: { setup: saved(row.setup_command), build: saved(row.build_command), test: saved(row.test_command) } } : undefined;
  const branchRow = (row: Record<string, unknown> | undefined): LocalBranchRow | undefined => {
    if (!row || !localBranchId.safeParse(row.id).success || !localBranchName.safeParse(row.name).success || !localBranchName.safeParse(row.base).success) return;
    const pushed = typeof row.pushed_commit === 'string' && localCommitId.safeParse(row.pushed_commit).success ? row.pushed_commit : null;
    return { id: row.id as string, repository: row.repository as string, name: row.name as string, base: row.base as string,
      remote: localBranchName.safeParse(row.base_remote).success ? row.base_remote as string : null,
      createdAt: row.created_at as number, pushedCommit: pushed, pushedAt: pushed ? row.pushed_at as number : null };
  };

  function find(folder: string, place: string) {
    return repository(db.prepare('SELECT * FROM local_repositories WHERE folder=? AND place=?')
      .get(localFolderId.parse(folder), place) as never);
  }
  function get(id: string) {
    return repository(db.prepare('SELECT * FROM local_repositories WHERE id=?').get(localBranchId.parse(id)) as never);
  }
  /** The repository's row, made the first time the person works with it: the perimeter is on until they turn it off. */
  function ensure(folder: string, place: string): LocalRepositoryRow {
    if (!placeOk(place)) throw new Error('Invalid place');
    return db.transaction(() => {
      const found = find(folder, place);
      if (found) return found;
      const id = randomUUID();
      db.prepare('INSERT INTO local_repositories(id,folder,place,perimeter,created_at) VALUES(?,?,?,1,?)').run(id, localFolderId.parse(folder), place, Date.now());
      audit('repos.local.repository', id, ['added', folder]);
      return { id, folder, place, perimeter: true, commands: { setup: null, build: null, test: null } };
    }).immediate();
  }
  /** `system`: the core turned it on itself, another repository stands at the place. */
  function setPerimeter(id: string, perimeter: boolean, actor: 'user' | 'system' = 'user') {
    db.transaction(() => {
      if (db.prepare('UPDATE local_repositories SET perimeter=? WHERE id=?').run(perimeter ? 1 : 0, localBranchId.parse(id)).changes)
        audit('repos.local.perimeter', id, [perimeter], actor);
    }).immediate();
  }
  /** The person's own commands. The audit says which are set, not what they are. */
  function setCommands(id: string, commands: RepositoryCommands) {
    const [setup, build, test] = [commands.setup, commands.build, commands.test].map(text => text === null ? null : savedCommand.parse(text));
    db.transaction(() => {
      if (db.prepare('UPDATE local_repositories SET setup_command=?, build_command=?, test_command=? WHERE id=?').run(setup, build, test, localBranchId.parse(id)).changes)
        audit('repos.local.commands', id, [setup !== null, build !== null, test !== null]);
    }).immediate();
  }
  function branches(repositoryId: string): LocalBranchRow[] {
    return (db.prepare('SELECT * FROM local_branches WHERE repository=? ORDER BY created_at, id').all(localBranchId.parse(repositoryId)) as Record<string, unknown>[])
      .flatMap(row => { const found = branchRow(row); return found ? [found] : []; });
  }
  function branch(id: string) {
    return branchRow(db.prepare('SELECT * FROM local_branches WHERE id=?').get(localBranchId.parse(id)) as never);
  }
  /** The repositories of a folder Flow keeps a record of. */
  function repositories(folder: string): LocalRepositoryRow[] {
    return (db.prepare('SELECT * FROM local_repositories WHERE folder=? ORDER BY created_at, id').all(localFolderId.parse(folder)) as never[])
      .flatMap(row => { const found = repository(row); return found ? [found] : []; });
  }
  /** Every branch of the folder's repositories: a folder with branches is not removed. */
  function inFolder(folder: string) {
    return db.prepare(`SELECT count(*) FROM local_branches b JOIN local_repositories r ON r.id=b.repository WHERE r.folder=?`)
      .pluck().get(localFolderId.parse(folder)) as number;
  }
  function addBranch(repositoryId: string, name: string, base: string, remote: string | null = null): { id: string } | { refused: 'exists' | 'limit' } {
    const [branchName, baseName, from] = [localBranchName.parse(name), localBranchName.parse(base), remote === null ? null : localBranchName.parse(remote)];
    return db.transaction(() => {
      if (db.prepare('SELECT 1 FROM local_branches WHERE repository=? AND name=?').get(repositoryId, branchName)) return { refused: 'exists' as const };
      if ((db.prepare('SELECT count(*) FROM local_branches WHERE repository=?').pluck().get(repositoryId) as number) >= maxLocalBranches)
        return { refused: 'limit' as const };
      const id = randomUUID();
      db.prepare('INSERT INTO local_branches(id,repository,name,base,base_remote,created_at) VALUES(?,?,?,?,?,?)')
        .run(id, localBranchId.parse(repositoryId), branchName, baseName, from, Date.now());
      audit('repos.local.branch', id, ['added', repositoryId]);
      return { id };
    }).immediate();
  }
  function removeBranch(id: string) {
    db.transaction(() => {
      // A push that still waits for the person goes with its branch.
      db.prepare(`UPDATE runtime.inbox_items SET status='rejected' WHERE mode=? AND status='pending'
        AND json_extract(content,'$.kind')='push' AND json_extract(content,'$.branch')=?`).run(mode, id);
      if (db.prepare('DELETE FROM local_branches WHERE id=?').run(localBranchId.parse(id)).changes) audit('repos.local.branch', id, ['removed']);
    }).immediate();
  }

  // Pushes in «Входящие». The card keeps all it shows, so that it is the same after a restart.
  const cardOf = (row: { id: string; version: number; status: string; content: string }): BranchPushCard | undefined => {
    try {
      const content = JSON.parse(row.content) as { push: unknown; digest: string };
      const card = branchPushCard.safeParse({ id: row.id, version: row.version, digest: content.digest, status: row.status, push: content.push });
      return card.success && card.data.digest === fingerprint(card.data.push) ? card.data : undefined;
    } catch { return undefined; }
  };
  function pending(branchId: string) {
    return !!db.prepare(`SELECT 1 FROM runtime.inbox_items WHERE mode=? AND status IN ('pending','approved')
      AND json_extract(content,'$.kind')='push' AND json_extract(content,'$.branch')=?`).get(mode, localBranchId.parse(branchId));
  }
  /**
   * `target`: the digest of the exact push address, never the address (it may hold a sign-in). The card shows only a
   * form without it, and two addresses may look the same there.
   */
  function createPush(owner: string, raw: BranchPush, target: string): BranchPushCard {
    const push = branchPush.parse(raw);
    const aim = digest.parse(target);
    const token = fingerprint(push);
    return db.transaction(() => {
      if (pending(push.branch)) throw new Error('Push pending');
      db.prepare(`INSERT INTO runtime.inbox_items(id,mode,title,status,created_at,content) VALUES(?,?,?,'pending',?,?)`)
        .run(push.id, mode, 'Отправить ветку', Date.parse(push.createdAt),
          JSON.stringify({ kind: 'push', owner: digest.parse(owner), digest: token, branch: push.branch, target: aim, push }));
      audit('repos.local.push.created', push.id, [push.branch, push.commit, token], 'user');
      return branchPushCard.parse({ id: push.id, version: 1, digest: token, status: 'pending', push });
    }).immediate();
  }
  function pushes(owner: string): BranchPushCard[] {
    return (db.prepare(`SELECT id, version, status, content FROM runtime.inbox_items WHERE mode=? AND status='pending'
      AND json_extract(content,'$.kind')='push' AND json_extract(content,'$.owner')=? ORDER BY created_at, id LIMIT 50`)
      .all(mode, digest.parse(owner)) as never[]).flatMap(row => { const card = cardOf(row); return card ? [card] : []; });
  }
  function push(owner: string, id: string) {
    const row = db.prepare(`SELECT id, version, status, content FROM runtime.inbox_items WHERE id=? AND mode=?
      AND json_extract(content,'$.kind')='push' AND json_extract(content,'$.owner')=?`).get(id, mode, digest.parse(owner)) as never;
    return row ? cardOf(row) : undefined;
  }
  /** The digest of the push address the card was made for; undefined for a card without one. */
  function pushTarget(owner: string, id: string) {
    const row = db.prepare(`SELECT json_extract(content,'$.target') AS target FROM runtime.inbox_items WHERE id=? AND mode=?
      AND json_extract(content,'$.kind')='push' AND json_extract(content,'$.owner')=?`).get(id, mode, digest.parse(owner)) as { target?: unknown } | undefined;
    const found = digest.safeParse(row?.target);
    return found.success ? found.data : undefined;
  }
  /** The last commit of the branch Flow sent to this very address; undefined: none it still has the card of. */
  function sent(branchId: string, target: string) {
    const found = localCommitId.safeParse(db.prepare(`SELECT json_extract(content,'$.push.commit') FROM runtime.inbox_items WHERE mode=? AND status='pushed'
      AND json_extract(content,'$.kind')='push' AND json_extract(content,'$.branch')=? AND json_extract(content,'$.target')=? ORDER BY created_at DESC, rowid DESC LIMIT 1`)
      .pluck().get(mode, localBranchId.parse(branchId), digest.parse(target)));
    return found.success ? found.data : undefined;
  }
  /** Spends the card once: false when it was decided already, changed or is not this person's. */
  function decidePush(owner: string, id: string, version: number, token: string, decision: 'approve' | 'reject') {
    return db.transaction(() => {
      const { changes } = db.prepare(`UPDATE runtime.inbox_items SET status=? WHERE id=? AND mode=? AND status='pending' AND version=?
        AND json_extract(content,'$.kind')='push' AND json_extract(content,'$.owner')=? AND json_extract(content,'$.digest')=?`)
        .run(decision === 'approve' ? 'approved' : 'rejected', id, mode, version, digest.parse(owner), token);
      if (!changes) return false;
      db.prepare(`INSERT INTO runtime.approvals(id,item_id,actor,decision,version,digest,ts) VALUES(?,?,'user',?,?,?,?)`)
        .run(id, id, decision, version, token, Date.now());
      audit('repos.local.push.' + (decision === 'approve' ? 'approved' : 'rejected'), id, [token]);
      return true;
    }).immediate();
  }
  /** What became of an approved push. A pushed one marks its branch. */
  function finishPush(id: string, outcome: 'pushed' | 'failed', branchId?: string, commit?: string) {
    db.transaction(() => {
      if (!db.prepare(`UPDATE runtime.inbox_items SET status=? WHERE id=? AND mode=? AND status='approved' AND json_extract(content,'$.kind')='push'`)
        .run(outcome, id, mode).changes) return;
      if (outcome === 'pushed' && branchId && commit)
        db.prepare('UPDATE local_branches SET pushed_commit=?, pushed_at=? WHERE id=?').run(localCommitId.parse(commit), Date.now(), localBranchId.parse(branchId));
      audit('repos.local.push.' + outcome, id, [], 'system');
    }).immediate();
  }
  /** An approved push the application did not finish: it may or may not have reached the remote, so it is not repeated. */
  function recover() {
    return db.prepare(`UPDATE runtime.inbox_items SET status='failed' WHERE mode=? AND status='approved' AND json_extract(content,'$.kind')='push'`)
      .run(mode).changes;
  }
  return { find, get, ensure, setPerimeter, setCommands, repositories, branches, branch, inFolder, addBranch, removeBranch, pending, createPush, pushes, push, pushTarget, sent, decidePush, finishPush, recover };
}
export type LocalBranchStore = ReturnType<typeof localBranchStore>;
