import { graphDigest, graphFiles } from '@flow/config';
import type { Storage } from '@flow/db';
import type { Redactor } from '@flow/logging';
import {
  editableWorkflowId, sameRevision, saveDraftInput, usesRemovedSteps, workflowRecord, type GraphRevision,
  type VersionedWorkflow, type WorkflowActor, type WorkflowDocument, type WorkflowSummary,
} from '@flow/shared';

export function workflowCatalog(home: string, history: Storage['graphs'], redactor: Redactor) {
  const files = graphFiles(home);
  const mailTemplate = !files.ids().includes('mail-digest') && !history.ids().includes('mail-digest');
  function safe(graph: WorkflowDocument) {
    if (redactor.containsSecret(JSON.stringify(graph))) throw new Error('Sensitive workflow');
    return graph;
  }
  function version(id: string, revision: number) {
    const saved = history.get(editableWorkflowId.parse(id), revision);
    if (graphDigest(safe(saved.graph)) !== saved.digest) throw new Error('Invalid history');
    return saved;
  }
  function read(id: string) {
    const approved = history.applied(id);
    let published: VersionedWorkflow | null = null;
    let conflict = false;
    try {
      const source = files.read(id, false);
      if (source && approved && source.digest === approved.digest) {
        published = { graph: safe(source.graph), revision: approved.revision, digest: approved.digest };
        history.rebuild(published);
      } else if (source || approved) conflict = true;
    } catch { conflict = true; }
    let raw: ReturnType<typeof files.read>;
    let damagedDraft: string | undefined;
    try { raw = files.read(id); }
    catch {
      // A malformed regular file can be restored only against its exact bytes.
      // Unsafe links and replacement directories still fail this second check.
      damagedDraft = files.draftHash(id);
      if (!damagedDraft) throw new Error('Changed draft');
    }
    let draft: VersionedWorkflow | null = null;
    if (raw) safe(raw.graph);
    history.reconcile(id, raw);
    if (raw) {
      const latest = history.latest(id);
      draft = latest && latest.digest === raw.digest ? version(id, latest.revision) :
        history.remember({ graph: raw.graph, revision: Math.max(latest?.revision ?? 0, approved?.revision ?? 0) + 1,
          digest: raw.digest }, { by: 'file', tool: 'import' });
    }
    const record = workflowRecord.parse({ id, published, applied: approved, draft, conflict, damagedDraft, changes: history.history(id) });
    return { record, hash: raw?.hash ?? damagedDraft ?? null };
  }
  function get(id: string) { return read(id).record; }
  function save(raw: { graph: WorkflowDocument; expected: GraphRevision | null }, actor: WorkflowActor = { by: 'user', tool: 'edit' }, damaged?: string) {
    const { graph, expected } = saveDraftInput.parse(raw);
    if (usesRemovedSteps(graph)) throw new Error('Removed steps');
    if (mailTemplate && graph.id === 'mail-digest') throw new Error('Reserved template');
    safe(graph);
    const { record, hash } = read(graph.id);
    if (record.damagedDraft !== damaged || !sameRevision(expected, record.draft) || record.applied?.status === 'archived') throw new Error('Stale draft');
    const digest = graphDigest(graph);
    if (record.draft?.digest === digest) return record.draft;
    const revision = Math.max(record.changes[0]?.revision ?? 0, record.applied?.revision ?? 0) + 1;
    return history.remember({ revision, digest, graph }, actor, () => files.write(graph, true, hash));
  }
  function summary(id: string): WorkflowSummary {
    try {
      const { draft, published, applied, conflict, damagedDraft } = get(id);
      return { id, name: draft?.graph.name ?? published?.graph.name ?? id, draft: !!draft && !sameRevision(draft, applied),
        state: conflict || damagedDraft || !(draft || published) ? 'invalid' : applied?.status === 'active' ? 'active' : 'offline' };
    } catch { return { id, name: id, draft: false, state: 'invalid' }; }
  }
  return {
    files, get, version, save, summary, mailTemplate,
    list: () => [...new Set([...files.ids(), ...history.ids()])].sort().map(summary),
    restore({ id, revision, expected, damagedDraft }: { id: string; revision: number; expected: GraphRevision | null; damagedDraft?: string },
      actor: WorkflowActor = { by: 'user', tool: 'restore' }) {
      const source = version(id, revision);
      return save({ graph: source.graph, expected }, actor, damagedDraft);
    },
  };
}
export type WorkflowCatalog = ReturnType<typeof workflowCatalog>;
