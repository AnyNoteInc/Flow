import { useEffect, useMemo, useReducer, useState } from 'react'
import { graphIssues, sameRevision, usesRemovedSteps, type WorkflowDocument, type WorkflowRecord } from '@flow/shared'
import { draftSaver, type SaveState } from './draft-saver'

export interface History { past: WorkflowDocument[]; now: WorkflowDocument; future: WorkflowDocument[]; mark?: string }
export type HistoryAction = { kind: 'change'; graph: WorkflowDocument; mark?: string } | { kind: 'load'; graph: WorkflowDocument } |
  { kind: 'undo' | 'redo' | 'seal' }

/** `mark` names the field being typed in: a run of keys in one field is one step back. `seal` ends it when the field is left. */
export function history(state: History, action: HistoryAction): History {
  const { past, now, future, mark } = state
  switch (action.kind) {
    case 'load': return { past: [], now: action.graph, future: [] }
    case 'seal': return mark ? { past, now, future } : state
    case 'change': return { now: action.graph, future: [], mark: action.mark,
      past: action.mark && action.mark === mark ? past : [...past, now].slice(-100) }
    case 'undo': return past.length ? { past: past.slice(0, -1), now: past.at(-1)!, future: [now, ...future] } : state
    case 'redo': return future.length ? { past: [...past, now], now: future[0]!, future: future.slice(1) } : state
  }
}

/** The draft on the screen: its history, its reasons not to be saved, and the saver. `draft` is null until the first edit of a published process. */
export function useDraft({ id, draft, person, unfinished }: WorkflowRecord, shown: WorkflowDocument, live: boolean) {
  // Edits the core kept for this person go on top of the version they were made on: if it changed meanwhile, saving them says so.
  const [first] = useState(() => {
    const on = unfinished ? unfinished.base : draft
    return { on, graph: sameRevision(on, draft) ? shown : undefined, now: unfinished ? JSON.parse(unfinished.text) as WorkflowDocument : shown }
  })
  const [state, change] = useReducer(history, { past: [], now: first.now, future: [] })
  const [saving, show] = useState<SaveState>('saved')
  const [saver] = useState(() => draftSaver({
    show, save: (graph, expected) => window.flow!.workflows.saveDraft({ graph, expected, autosave: true }),
    read: async () => (await window.flow!.workflows.get(id)).draft,
    removed: graph => usesRemovedSteps(graph, live),
    replaced: next => change({ kind: 'load', graph: next.graph }),
    // The window may close at any moment and the application goes on: the core has every edit before it is saved.
    keep: edits => { if (person) window.flow?.workflows.keepEdits({ id, person, edits: edits && { base: edits.base, text: JSON.stringify(edits.graph) } }).catch(() => {}) },
  }))
  useEffect(() => {
    const api = window.flow
    if (!api) return
    saver.open(first.on, first.graph)
    const stop = api.on('workflows.changed', row => { if (row.id === id) void saver.outside() })
    const hide = () => { if (document.hidden) void saver.push() }
    document.addEventListener('visibilitychange', hide)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', hide)
      void saver.flush().finally(saver.close)
    }
  }, [id, first, saver])
  useEffect(() => { saver.edit(state.now) }, [state.now, saver])
  const issues = useMemo(() => graphIssues(state.now, live), [state.now, live])
  return { graph: state.now, change, saving, issues, saver, canUndo: state.past.length > 0, canRedo: state.future.length > 0 }
}
