import { graphDigest, graphFiles } from '@flow/config';
import type { Storage } from '@flow/db';
import type { Redactor } from '@flow/logging';
import {
  copyGraph, editableWorkflowId, Refusal, sameRevision, saveDraftInput, templateCatalog, templateGraph, usesRemovedSteps, withoutRemovedSteps, workflowRecord, type CreateProcess, type GraphRevision,
  type ProcessTemplate, type RemoveDraft, type RemoveResult,
  type VersionedWorkflow, type WorkflowActor, type WorkflowDocument, type WorkflowSummary,
} from '@flow/shared';

const templateIds: Record<ProcessTemplate, string> = { blank: 'process', day: 'day-plan', letters: 'letters', review: 'review' };

export function workflowCatalog(home: string, history: Storage['graphs'], redactor: Redactor) {
  const files = graphFiles(home);
  const mailTemplate = !files.ids().includes('mail-digest') && !history.ids().includes('mail-digest');
  const live = history.mode !== 'replay';
  const removed = (graph: WorkflowDocument) => usesRemovedSteps(graph, live);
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
  function save(raw: { graph: WorkflowDocument; expected: GraphRevision | null; autosave?: true },
    actor: WorkflowActor = { by: 'user', tool: raw.autosave ? 'autosave' : 'edit' }, damaged?: string) {
    const { graph, expected } = saveDraftInput.parse(raw);
    if (removed(graph)) throw new Error('Removed steps');
    if (mailTemplate && graph.id === 'mail-digest') throw new Error('Reserved template');
    safe(graph);
    const { record, hash } = read(graph.id);
    if (record.applied?.status === 'archived') throw new Error('Archived workflow');
    if (record.damagedDraft !== damaged || !sameRevision(expected, record.draft)) throw new Refusal('CONFLICT');
    const digest = graphDigest(graph);
    if (record.draft?.digest === digest) return record.draft;
    return history.remember({ revision: history.next(graph.id, actor), digest, graph }, actor, () => files.write(graph, true, hash));
  }
  function summary(id: string): WorkflowSummary {
    try {
      const { draft, published, applied, conflict, damagedDraft } = get(id);
      return { id, name: draft?.graph.name ?? published?.graph.name ?? id, draft: !!draft && !sameRevision(draft, applied),
        state: conflict || damagedDraft || !(draft || published) ? 'invalid' : applied?.status === 'active' ? 'active' : 'offline' };
    } catch { return { id, name: id, draft: false, state: 'invalid' }; }
  }
  const list = () => [...new Set([...files.ids(), ...history.ids()])].sort().map(summary);
  function free(base: string, taken: (value: string) => boolean, join: string) {
    for (let n = 1; ; n++) {
      const value = n === 1 ? base : base + join + n;
      if (!taken(value)) return value;
    }
  }
  /** S8-11: a new draft from a template, or a copy of a draft, of a published process or of one version, without the steps «Поток» no longer has. */
  function create(input: CreateProcess): VersionedWorkflow {
    const source = input.kind === 'copy' ? input.revision ? version(input.id, input.revision) : (({ draft, published }) => draft ?? published)(get(input.id)) : null;
    if (input.kind === 'copy' && !source) throw new Error('Nothing to copy');
    const names = new Set(list().map(item => item.name)), ids = new Set(files.ids());
    const id = free(input.kind === 'copy' ? input.id.slice(0, 30).replace(/-+$/, '') + '-copy' : templateIds[input.template],
      value => ids.has(value) || history.known(value), '-');
    const name = free(input.kind === 'copy' ? source!.graph.name.slice(0, 85).trim() + ' · копия' : templateCatalog[input.template].title, value => names.has(value), ' ');
    return save({ graph: input.kind === 'copy' ? copyGraph(withoutRemovedSteps(source!.graph, live), id, name) : { ...templateGraph(input.template, id), name }, expected: null },
      { by: 'user', tool: input.kind, ...(source && input.kind === 'copy' && { source: { id: input.id, revision: source.revision } }) });
  }
  /** Deletes a draft for good. A process whose file is gone or cannot be read goes the same way. */
  function remove({ id, expected, damagedDraft }: RemoveDraft): RemoveResult {
    const reason = history.kept(id);
    if (reason) return { ok: false, reason };
    try {
      const { record, hash } = read(id);
      if (record.conflict) return { ok: false, reason: 'published' };
      if (!sameRevision(expected, record.draft) || record.damagedDraft !== damagedDraft) return { ok: false, reason: 'changed' };
      if (hash) files.retract(id, hash, true);
      history.remove(id);
      return { ok: true };
    } catch (error) {
      if (error instanceof Refusal && error.code === 'CONFLICT') return { ok: false, reason: 'changed' };
      throw error;
    }
  }
  return {
    files, get, version, save, summary, mailTemplate, list, create, remove,
    /** Built on something this «Поток» no longer has (S8-03, S8-04). */
    removed,
    restore({ id, revision, expected, damagedDraft }: { id: string; revision: number; expected: GraphRevision | null; damagedDraft?: string },
      actor: WorkflowActor = { by: 'user', tool: 'restore' }) {
      const source = version(id, revision);
      return save({ graph: source.graph, expected }, actor, damagedDraft);
    },
  };
}
export type WorkflowCatalog = ReturnType<typeof workflowCatalog>;
