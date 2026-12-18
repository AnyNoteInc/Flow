import { graphDigest, graphFiles } from '@flow/config';
import type { Storage } from '@flow/db';
import type { Redactor } from '@flow/logging';
import {
  editableWorkflowId, sameRevision, saveDraftInput, workflowRecord, type GraphRevision,
  type VersionedWorkflow, type WorkflowActor, type WorkflowDocument, type WorkflowSummary,
} from '@flow/shared';

export function workflowCatalog(home: string, history: Storage['graphs'], redactor: Redactor) {
  const files = graphFiles(home);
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
    const raw = files.read(id);
    let draft: VersionedWorkflow | null = null;
    if (raw) {
      safe(raw.graph);
      const latest = history.latest(id);
      draft = latest && latest.digest === raw.digest ? version(id, latest.revision) :
        history.remember({ graph: raw.graph, revision: Math.max(latest?.revision ?? 0, approved?.revision ?? 0) + 1,
          digest: raw.digest }, { by: 'file', tool: 'import' });
    }
    const record = workflowRecord.parse({ id, published, applied: approved, draft, conflict, changes: history.history(id) });
    return { record, hash: raw?.hash ?? null };
  }
  function get(id: string) { return read(id).record; }
  function save(raw: { graph: WorkflowDocument; expected: GraphRevision | null }, actor: WorkflowActor = { by: 'user', tool: 'edit' }) {
    const { graph, expected } = saveDraftInput.parse(raw);
    safe(graph);
    const { record, hash } = read(graph.id);
    if (!sameRevision(expected, record.draft) || record.applied?.status === 'archived') throw new Error('Stale draft');
    const digest = graphDigest(graph);
    if (record.draft?.digest === digest) return record.draft;
    const revision = Math.max(record.changes[0]?.revision ?? 0, record.applied?.revision ?? 0) + 1;
    return history.remember({ revision, digest, graph }, actor, () => files.write(graph, true, hash));
  }
  function summary(id: string): WorkflowSummary {
    try {
      const { draft, published, applied, conflict } = get(id);
      return { id, name: draft?.graph.name ?? published?.graph.name ?? id, draft: !!draft && !sameRevision(draft, applied),
        state: conflict ? 'invalid' : applied?.status === 'active' ? 'active' : 'offline' };
    } catch { return { id, name: id, draft: false, state: 'invalid' }; }
  }
  return {
    files, get, version, save, summary,
    list: () => files.ids().map(summary),
    restore({ id, revision, expected }: { id: string; revision: number; expected: GraphRevision | null },
      actor: WorkflowActor = { by: 'user', tool: 'restore' }) {
      const source = version(id, revision);
      return save({ graph: source.graph, expected }, actor);
    },
  };
}
export type WorkflowCatalog = ReturnType<typeof workflowCatalog>;
