import { questionSlot, trainingFiles } from '@flow/config';
import type { Storage } from '@flow/db';
import { clearProjectSlot, openProjectSlot, verifiedProject } from '@flow/engine';
import type { RepositoryRecord, RepositoryRef } from '@flow/shared';
import { repoAvailability, repositoryTargets } from './repositories';

type Slot = Awaited<ReturnType<typeof openProjectSlot>>;
export function checkedRoot(home: string, db: Storage, item: RepositoryRecord) {
  if (db.runs.mode !== 'replay' || repoAvailability(item, repositoryTargets(db)) !== 'available') return;
  const workspace = db.getSettings('data').workspace ?? 'workspace';
  try {
    return verifiedProject({ home, store: db.repos, item, workspace, files: trainingFiles(item.id),
      check: () => db.repos.get(item.id)?.revision === item.revision });
  } catch { return; }
}

export function projectWorkspaces(home: string, db: Storage) {
  let closing = false;
  const waiting: (() => void)[] = [];
  const pending = new Set<Promise<unknown>>();
  let active = 0;
  function pump() {
    while (waiting.length && (closing || active < (db.getSettings('codex').slots ?? 1))) {
      active++;
      waiting.shift()!();
    }
  }
  function run<T>(id: string, revision: number, current: () => boolean, work: (slot: Slot) => Promise<T>) {
    const item = db.repos.get(id);
    const workspace = db.getSettings('data').workspace ?? 'workspace';
    const epoch = db.access.epoch();
    function check() {
      if (closing || db.runs.mode !== 'replay' || !current() || db.access.epoch() !== epoch ||
          (db.getSettings('data').workspace ?? 'workspace') !== workspace) return false;
      const now = db.repos.get(id);
      return !!now && now.revision === revision && repoAvailability(now, repositoryTargets(db)) === 'available';
    }
    async function execute() {
      if (!item || !check()) throw new Error('Недоступная версия проекта.');
      await new Promise<void>(resolve => { waiting.push(resolve); pump(); });
      try {
        if (!check()) throw new Error('Право на проект отозвано.');
        const slot = await openProjectSlot({ home, workspace, item, files: trainingFiles(id), store: db.repos, check,
          inspect: slot => questionSlot(home, slot) });
        try {
          slot.verify();
          const result = await work(slot);
          slot.verify();
          return result;
        } finally { slot.close(); }
      } finally { active--; pump(); }
    }
    const promise = execute();
    pending.add(promise);
    return promise.finally(() => pending.delete(promise));
  }
  function allowed(target: RepositoryRef, commit?: string) {
    if (closing || db.runs.mode !== 'replay' || target.workspace !== (db.getSettings('data').workspace ?? 'workspace')) return false;
    const entry = db.repos.get(target.id);
    if (!entry || entry.revision !== target.revision || repoAvailability(entry, repositoryTargets(db)) !== 'available') return false;
    const binding = db.repos.binding(target.id, target.workspace, entry.source);
    if (!binding || binding.pending) return !commit;
    const root = checkedRoot(home, db, entry);
    return !!root && (!commit || root.binding.commit === commit);
  }
  function recover() {
    if (db.runs.mode !== 'replay') return;
    for (const row of db.repos.stranded()) {
      try {
        if (clearProjectSlot(home, row.workspace, row.run, row.identity)) db.repos.release(row.run);
      } catch { /* Retain the identity and leave an unverified replacement untouched. */ }
    }
  }
  async function close() {
    closing = true;
    pump();
    await Promise.allSettled(pending);
  }
  return { run, allowed, recover, close, resize: pump };
}
export type ProjectWorkspaces = ReturnType<typeof projectWorkspaces>;
