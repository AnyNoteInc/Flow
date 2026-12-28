import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { templateGraph, type GraphRevision, type VersionedWorkflow, type WorkflowDocument } from '@flow/shared'
import { draftSaver, type SaveState } from './draft-saver'
import { history, type History } from './graph-editor'

const graph = templateGraph('blank', 'plan')
const named = (name: string): WorkflowDocument => ({ ...graph, name })
const version = (graph: WorkflowDocument, revision: number): VersionedWorkflow => ({ graph, revision, digest: String(revision).padStart(64, '0') } as VersionedWorkflow)
/** The core with one draft: refuses a save on top of a version it no longer has. */
function core() {
  let disk = version(graph, 1)
  const states: SaveState[] = [], replaced: string[] = [], held: ([string, number | undefined] | null)[] = []
  const save = vi.fn(async (next: WorkflowDocument, expected: GraphRevision | null) => {
    if (expected?.revision !== disk.revision) throw new Error('CONFLICT')
    return disk = version(next, disk.revision + 1)
  })
  const saver = draftSaver({ save, read: async () => disk, show: state => states.push(state), replaced: draft => replaced.push(draft.graph.name), delay: 100,
    keep: edits => held.push(edits && [edits.graph.name, edits.base?.revision]) })
  saver.open(disk, disk.graph)
  return { saver, save, states, replaced, held, disk: () => disk, outside: (next: WorkflowDocument) => { disk = version(next, disk.revision + 1); return saver.outside() } }
}
beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

it('saves once the person stops typing, and only what differs from the kept version', async () => {
  const { saver, save, states, disk } = core()
  saver.edit(named('П')); saver.edit(named('План'))
  expect(save).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(150)
  expect(save).toHaveBeenCalledTimes(1)
  expect([disk().graph.name, states.at(-1)]).toEqual(['План', 'saved'])
  saver.edit(named('План '))
  await vi.advanceTimersByTimeAsync(150)
  expect(save).toHaveBeenCalledTimes(1)
  saver.edit(named(''))
  await vi.advanceTimersByTimeAsync(150)
  expect(states.at(-1)).toBe('invalid')
  expect(await saver.flush()).toEqual({ saved: false })
})
it('keeps what was typed while a save was under way', async () => {
  const { saver, save, disk } = core()
  save.mockImplementationOnce(async next => { saver.edit(named('Позже')); return version(next, 1) })
  saver.edit(named('Раньше'))
  expect(await saver.flush()).toEqual({ saved: true, version: { revision: 2, digest: disk().digest } })
  expect(disk().graph.name).toBe('Позже')
})
it('takes a version from outside when nothing here is unsaved, and asks the person otherwise', async () => {
  const { saver, states, replaced, disk, outside } = core()
  await outside(named('Из чата'))
  expect(replaced).toEqual(['Из чата'])
  saver.edit(named('Моё'))
  await outside(named('Из файла'))
  expect([states.at(-1), replaced.length, await saver.flush()]).toEqual(['conflict', 1, { saved: false }])
  await saver.keepMine()
  expect([states.at(-1), disk().graph.name]).toEqual(['saved', 'Моё'])
  saver.edit(named('Ещё моё'))
  await outside(named('Чужое'))
  await saver.takeTheirs()
  expect([replaced.at(-1), await saver.flush()]).toEqual(['Чужое', { saved: true, version: { revision: disk().revision, digest: disk().digest } }])
})
it('tells a refused save on an unchanged draft from a conflict and lets it be repeated', async () => {
  const { saver, save, states, disk } = core()
  save.mockRejectedValueOnce(new Error('No dates'))
  saver.edit(named('План'))
  await vi.advanceTimersByTimeAsync(150)
  expect(states.at(-1)).toBe('failed')
  await saver.push()
  expect(disk().graph.name).toBe('План')
})

it('has the core keep only what is not saved, on top of the version it belongs to', async () => {
  const { saver, held, outside } = core()
  saver.edit(graph)
  saver.edit(graph)
  expect(held).toEqual([null])
  saver.edit(named('План'))
  await vi.advanceTimersByTimeAsync(150)
  saver.edit(named(''))
  expect(held.slice(1)).toEqual([['План', 1], null, ['', 2]])
  await outside(named('Чужое'))
  await saver.takeTheirs()
  expect(held.at(-1)).toBeNull()
})
it('tells a published process nobody edited from edits without a version', async () => {
  const save = vi.fn(async (next: WorkflowDocument) => version(next, 2)), keep = vi.fn()
  const saver = draftSaver({ save, read: async () => null, show() {}, replaced() {}, keep, delay: 100 })
  saver.open(null, graph)
  saver.edit(graph)
  expect(await saver.flush()).toEqual({ saved: true })
  expect([save.mock.calls.length, keep.mock.calls]).toEqual([0, [[null]]])
  saver.edit(named(''))
  expect(await saver.flush()).toEqual({ saved: false })
  saver.edit(named('План'))
  expect(await saver.flush()).toMatchObject({ saved: true, version: { revision: 2 } })
})
it('goes on with edits the core kept: saves them, meets its own save, and asks when the draft changed', async () => {
  const mine = named('Моё'), open = (disk: VersionedWorkflow, on: GraphRevision, known?: WorkflowDocument) => {
    const states: SaveState[] = [], save = vi.fn(async (next: WorkflowDocument, expected: GraphRevision | null) => {
      if (expected?.revision !== disk.revision) throw new Error('CONFLICT')
      return version(next, disk.revision + 1)
    })
    const saver = draftSaver({ save, read: async () => disk, show: state => states.push(state), replaced() {}, keep() {}, delay: 100 })
    saver.open(on, known)
    saver.edit(mine)
    return { states, save }
  }
  const first = version(graph, 1)
  const next = open(first, first, graph), met = open(version(mine, 2), first), changed = open(version(named('Чужое'), 2), first)
  await vi.advanceTimersByTimeAsync(150)
  expect([next, met, changed].map(({ states }) => states.at(-1))).toEqual(['saved', 'saved', 'conflict'])
  expect(next.save).toHaveBeenCalledTimes(1)
})
it('leaves a draft of an earlier release with unseen text alone until somebody edits it', async () => {
  const old = named('План\u200b'), save = vi.fn(async (next: WorkflowDocument) => version(next, 2)), states: SaveState[] = [], keep = vi.fn()
  const saver = draftSaver({ save, read: async () => version(old, 1), show: state => states.push(state), replaced() {}, keep, delay: 100 })
  saver.open(version(old, 1), old)
  saver.edit(old)
  expect([await saver.flush(), states.at(-1), keep.mock.calls]).toEqual([{ saved: true, version: expect.anything() }, 'saved', [[null]]])
  saver.edit({ ...old, project: 'other' })
  expect([await saver.flush(), states.at(-1)]).toEqual([{ saved: false }, 'invalid'])
  saver.edit(named('План'))
  expect(await saver.flush()).toMatchObject({ saved: true, version: { revision: 2 } })
})

it('undoes a field as a whole and the next one apart', () => {
  let state: History = { past: [], now: graph, future: [] }
  const change = (name: string, mark?: string) => { state = history(state, { kind: 'change', graph: named(name), mark }) }
  change('А', 'name'); change('Аб', 'name')
  state = history(state, { kind: 'seal' })
  change('Абв', 'name'); change('Блок')
  const undone = ['Абв', 'Аб', graph.name, graph.name]
  expect(undone.map(() => (state = history(state, { kind: 'undo' })).now.name)).toEqual(undone)
  expect(undone.map(() => (state = history(state, { kind: 'redo' })).now.name)).toEqual(['Аб', 'Абв', 'Блок', 'Блок'])
  state = history(state, { kind: 'undo' })
  change('Другое')
  expect(state.future).toEqual([])
  expect(history(state, { kind: 'load', graph })).toEqual({ past: [], now: graph, future: [] })
})
