// The caller retains this lease through every step, including a wait. A
// subsequent login with the same owner cannot restore an old run.
export function sessionRuns() {
  const active = new Map<string, () => string | undefined>();
  function start(id: string, owner: () => string | undefined, enqueue: (canStart: () => boolean) => string) {
    if (active.has(id) || !owner()) throw new Error('Missing session');
    active.set(id, owner);
    try { return enqueue(() => active.get(id) === owner && !!owner()); }
    catch (error) { active.delete(id); throw error; }
  }
  return {
    start,
    owner(id: string) {
      const user = active.get(id)?.();
      if (!user) throw new Error('Inactive session');
      return user;
    },
    finish(id: string) { active.delete(id); },
    revoke(cancel: (id: string) => void) {
      const ids = [...active.keys()];
      active.clear();
      for (const id of ids) cancel(id);
    },
  };
}
export type SessionStart = ReturnType<typeof sessionRuns>['start'];
