import { useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { graphIssues, type VersionedWorkflow, type WorkflowDocument } from '@flow/shared'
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

/** Edits that cannot be saved yet, kept while the application is open: the person may leave the page to look something up. */
const unfinished = new Map<string, { base: VersionedWorkflow | null; graph: WorkflowDocument }>()

/** The draft on the screen: its history, its reasons not to be saved, and the saver. `draft` is null until the first edit of a published process. */
export function useDraft(draft: VersionedWorkflow | null, shown: WorkflowDocument) {
  const id = shown.id
  // Kept edits go on top of the version they were made on: if it changed meanwhile, saving them says so.
  const [first] = useState(() => { const kept = unfinished.get(id); return { base: kept ? kept.base : draft, shown, now: kept?.graph ?? shown } })
  const [state, change] = useReducer(history, { past: [], now: first.now, future: [] })
  const [saving, show] = useState<SaveState>('saved')
  const latest = useRef(state.now)
  const [saver] = useState(() => draftSaver({
    show, save: (graph, expected) => window.flow!.workflows.saveDraft({ graph, expected, autosave: true }),
    read: async () => (await window.flow!.workflows.get(id)).draft,
    replaced: next => change({ kind: 'load', graph: next.graph }),
  }))
  useEffect(() => {
    const api = window.flow
    if (!api) return
    saver.open(first.base, first.base?.graph ?? first.shown)
    const stop = api.on('workflows.changed', row => { if (row.id === id) void saver.outside() })
    const hide = () => { if (document.hidden) void saver.push() }
    document.addEventListener('visibilitychange', hide)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', hide)
      void saver.flush().then(saved => {
        if (saved) unfinished.delete(id)
        else unfinished.set(id, { base: saver.base(), graph: latest.current })
      }).finally(saver.close)
    }
  }, [id, first, saver])
  useEffect(() => { latest.current = state.now; saver.edit(state.now) }, [state.now, saver])
  const issues = useMemo(() => graphIssues(state.now), [state.now])
  return { graph: state.now, change, saving, issues, saver, canUndo: state.past.length > 0, canRedo: state.future.length > 0 }
}
/** The process is gone: nothing of it comes back when its id is used again. */
export function forgetDraft(id: string) { unfinished.delete(id) }
