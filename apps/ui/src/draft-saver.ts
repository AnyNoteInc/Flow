import { cleanGraph, sameRevision, savedWorkflow, workflowDocument, type GraphRevision, type VersionedWorkflow, type WorkflowDocument } from '@flow/shared'

export type SaveState = 'saved' | 'waiting' | 'saving' | 'invalid' | 'conflict' | 'failed'
interface Options {
  save: (graph: WorkflowDocument, expected: GraphRevision | null) => Promise<VersionedWorkflow>
  /** The draft the core has now; null when there is none. */
  read: () => Promise<VersionedWorkflow | null>
  show: (state: SaveState) => void
  /** A version from the chat, another window or the disk, taken because nothing here was unsaved or the person chose it. */
  replaced: (draft: VersionedWorkflow) => void
  /** What is not saved now and the version it goes on top of; null once everything is. */
  keep: (edits: { base: GraphRevision | null; graph: WorkflowDocument } | null) => void
  /** Built on something «Поток» no longer has: it stays on the screen, and the core would refuse it. */
  removed?: (graph: WorkflowDocument) => boolean
  delay?: number
}
const revisionOf = ({ revision, digest }: GraphRevision): GraphRevision => ({ revision, digest })

/** Saves the draft while a person edits it: one request at a time, always on top of the last version the core confirmed. */
export function draftSaver({ save, read, show, replaced, keep, removed, delay = 900 }: Options) {
  let base: GraphRevision | null = null
  let now: WorkflowDocument | undefined
  /** What the core has, or shows when there is no draft: a graph equal to it needs no saving. */
  let kept: WorkflowDocument | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let running: Promise<void> | undefined
  let blocked = false
  let holding = true
  /** Undefined while a field is unfinished. The parsed copy: a block built on the screen has its keys in another order. */
  const ready = () => now && !removed?.(now) ? savedWorkflow.safeParse(cleanGraph(now)).data : undefined
  const same = (graph?: WorkflowDocument) => !!graph && JSON.stringify(graph) === JSON.stringify(kept)
  /** By the rules of reading: what an earlier release saved is saved, even if it could not be saved again. */
  const clean = () => !now || same(workflowDocument.safeParse(cleanGraph(now)).data)
  function hold() {
    const unsaved = !clean()
    if (unsaved || holding) keep(unsaved ? { base, graph: now! } : null)
    holding = unsaved
  }

  /** The version of the core is what is on the screen already: the reply to an earlier save was missed. */
  function met(disk?: VersionedWorkflow | null) {
    if (!disk || !now || JSON.stringify(disk.graph) !== JSON.stringify(ready())) return false
    base = revisionOf(disk)
    kept = disk.graph
    blocked = false
    hold()
    show('saved')
    return true
  }
  function later() {
    clearTimeout(timer)
    if (blocked) return show('conflict')
    if (clean()) return show('saved')
    if (!ready()) return show('invalid')
    show('waiting')
    timer = setTimeout(() => void push(), delay)
  }
  function push(): Promise<void> {
    clearTimeout(timer)
    return running ??= attempt().finally(() => { running = undefined })
  }
  async function attempt() {
    const graph = ready()
    if (!graph || blocked || clean()) return later()
    show('saving')
    try {
      const saved = await save(graph, base)
      base = revisionOf(saved)
      kept = saved.graph
      hold()
    } catch {
      const disk = await read().catch(() => undefined)
      if (met(disk)) return
      blocked = disk !== undefined && !sameRevision(disk, base)
      return show(blocked ? 'conflict' : 'failed')
    }
    later()
  }
  function take(draft: VersionedWorkflow) {
    base = revisionOf(draft)
    now = kept = draft.graph
    blocked = false
    hold()
    show('saved')
    replaced(draft)
  }
  return {
    /** `graph`: what the version `on` holds, or the published version when there is no draft yet. Undefined when `on` is no longer the draft. */
    open(on: GraphRevision | null, graph?: WorkflowDocument) { clearTimeout(timer); base = on && revisionOf(on); now = kept = graph; blocked = false },
    base: () => base,
    edit(graph: WorkflowDocument) { now = graph; hold(); if (!running) later() },
    push,
    /** Before a check, a publication or leaving the page. `saved`: nothing is left unsaved; `version`: the draft of the core, if there is one. */
    async flush() {
      await push()
      if (!clean() && ready() && !blocked) await push() // typed while the previous save was under way
      const saved = clean()
      return { saved, version: saved && base ? base : undefined }
    },
    /** `workflows.changed` arrives before the reply to our own save, so wait for the reply first. */
    async outside() {
      await running
      const before = base
      const disk = await read().catch(() => undefined)
      if (running || base !== before || !disk || sameRevision(disk, base)) return
      if (met(disk)) return
      if (!clean()) { blocked = true; return later() }
      take(disk)
    },
    async keepMine() { const disk = await read(); base = disk && revisionOf(disk); kept = disk?.graph; blocked = false; return push() },
    async takeTheirs() { const disk = await read(); if (disk) take(disk) },
    close() { clearTimeout(timer) },
  }
}
