import { randomUUID } from 'node:crypto';
import { sameRevision, type GraphRevision, type KeepEditsInput, type UnfinishedEdits } from '@flow/shared';

/**
 * S8-11: what a person typed into a process and the core could not save yet. The window may close while the application
 * goes on, so the text waits here, in memory only, for the account that typed it.
 */
export function unfinishedEdits(owner: () => string | undefined) {
  const limit = 50;
  const people = new Map<string, { mark: string; edits: Map<string, UnfinishedEdits> }>();
  let current = { mark: randomUUID() as string, edits: new Map<string, UnfinishedEdits>() };
  /** Codex may be away for a moment: until somebody else signs in, the last person is still at the screen. */
  function person() {
    const now = owner();
    if (!now) return current;
    // What was typed before the first sign-in of this start belongs to the person who then signed in.
    const known = people.get(now) ?? (people.size ? { mark: randomUUID() as string, edits: new Map<string, UnfinishedEdits>() } : current);
    people.set(now, known);
    return current = known;
  }
  return {
    read(id: string) {
      const { mark, edits } = person(), unfinished = edits.get(id);
      return { person: mark, ...(unfinished && { unfinished }) };
    },
    /** A page of the last account may still answer after the change: its mark is no longer the current one. */
    keep({ id, person: mark, edits: value }: KeepEditsInput) {
      const { mark: now, edits } = person();
      if (mark !== now) return;
      edits.delete(id);
      if (value) edits.set(id, value);
      if (edits.size > limit) edits.delete(edits.keys().next().value!);
    },
    /** The draft was saved from the page: later edits go on top of the new version, also when the window closed before the reply. */
    saved(id: string, expected: GraphRevision | null, { revision, digest }: GraphRevision) {
      const { edits } = person(), kept = edits.get(id);
      if (kept && sameRevision(kept.base, expected)) edits.set(id, { ...kept, base: { revision, digest } });
    },
    /** The process is gone: nothing of it comes back when its id is used again. */
    forget(id: string) { for (const { edits } of [current, ...people.values()]) edits.delete(id); },
  };
}
