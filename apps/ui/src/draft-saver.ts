import { cleanGraph, sameRevision, workflowDocument, type GraphRevision, type VersionedWorkflow, type WorkflowDocument } from '@flow/shared'

export type SaveState = 'saved' | 'waiting' | 'saving' | 'invalid' | 'conflict' | 'failed'
interface Options {
  save: (graph: WorkflowDocument, expected: GraphRevision | null) => Promise<VersionedWorkflow>
  /** The draft the core has now; null when there is none. */
  read: () => Promise<VersionedWorkflow | null>
  show: (state: SaveState) => void
  /** A version from the chat, another window or the disk, taken because nothing here was unsaved or the person chose it. */
  replaced: (draft: VersionedWorkflow) => void
  delay?: number
}
const revisionOf = ({ revision, digest }: GraphRevision): GraphRevision => ({ revision, digest })

/** Saves the draft while a person edits it: one request at a time, always on top of the last version the core confirmed. */
export function draftSaver({ save, read, show, replaced, delay = 900 }: Options) {
  let base: VersionedWorkflow | null = null
  let now: WorkflowDocument | undefined
  /** What the core has, or shows when there is no draft: a graph equal to it needs no saving. */
  let kept: WorkflowDocument | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let running: Promise<void> | undefined
  let blocked = false
  /** Undefined while a field is unfinished. The parsed copy: a block built on the screen has its keys in another order. */
  const ready = () => now && workflowDocument.safeParse(cleanGraph(now)).data
  const same = (graph?: WorkflowDocument) => !!graph && JSON.stringify(graph) === JSON.stringify(kept)
  const clean = () => same(ready())

  function later() {
    clearTimeout(timer)
    if (blocked) return show('conflict')
    const graph = ready()
    if (same(graph)) return show('saved')
    if (!graph) return show('invalid')
    show('waiting')
    timer = setTimeout(() => void push(), delay)
  }
  function push(): Promise<void> {
    clearTimeout(timer)
    return running ??= attempt().finally(() => { running = undefined })
  }
  async function attempt() {
    const graph = ready()
    if (!graph || blocked || same(graph)) return later()
    show('saving')
    try {
      base = await save(graph, base && revisionOf(base))
      kept = base.graph
    } catch {
      const disk = await read().catch(() => undefined)
      blocked = disk !== undefined && !sameRevision(disk, base)
      return show(blocked ? 'conflict' : 'failed')
    }
    later()
  }
  function take(draft: VersionedWorkflow) {
    base = draft
    now = kept = draft.graph
    blocked = false
    show('saved')
    replaced(draft)
  }
  return {
    /** `graph` is what the screen starts with when there is no draft yet: the published version. */
    open(draft: VersionedWorkflow | null, graph = draft?.graph) { clearTimeout(timer); base = draft; now = kept = graph; blocked = false },
    base: () => base,
    edit(graph: WorkflowDocument) { now = graph; if (!running) later() },
    push,
    /** Before a check, a publication or leaving the page: the confirmed version, or undefined when it cannot be saved. */
    async flush() {
      await push()
      if (!clean() && ready() && !blocked) await push() // typed while the previous save was under way
      return clean() && base ? revisionOf(base) : undefined
    },
    /** `workflows.changed` arrives before the reply to our own save, so wait for the reply first. */
    async outside() {
      await running
      const before = base
      const disk = await read().catch(() => undefined)
      if (running || base !== before || !disk || sameRevision(disk, base)) return
      if (now && !clean()) { blocked = true; return later() }
      take(disk)
    },
    async keepMine() { base = await read(); kept = base?.graph; blocked = false; return push() },
    async takeTheirs() { const disk = await read(); if (disk) take(disk) },
    close() { clearTimeout(timer) },
  }
}
