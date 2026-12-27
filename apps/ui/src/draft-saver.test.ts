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
  const states: SaveState[] = [], replaced: string[] = []
  const save = vi.fn(async (next: WorkflowDocument, expected: GraphRevision | null) => {
    if (expected?.revision !== disk.revision) throw new Error('CONFLICT')
    return disk = version(next, disk.revision + 1)
  })
  const saver = draftSaver({ save, read: async () => disk, show: state => states.push(state), replaced: draft => replaced.push(draft.graph.name), delay: 100 })
  saver.open(disk)
  return { saver, save, states, replaced, disk: () => disk, outside: (next: WorkflowDocument) => { disk = version(next, disk.revision + 1); return saver.outside() } }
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
  expect(await saver.flush()).toBeUndefined()
})
it('keeps what was typed while a save was under way', async () => {
  const { saver, save, disk } = core()
  save.mockImplementationOnce(async next => { saver.edit(named('Позже')); return version(next, 1) })
  saver.edit(named('Раньше'))
  expect(await saver.flush()).toEqual({ revision: 2, digest: disk().digest })
  expect(disk().graph.name).toBe('Позже')
})
it('takes a version from outside when nothing here is unsaved, and asks the person otherwise', async () => {
  const { saver, states, replaced, disk, outside } = core()
  await outside(named('Из чата'))
  expect(replaced).toEqual(['Из чата'])
  saver.edit(named('Моё'))
  await outside(named('Из файла'))
  expect([states.at(-1), replaced.length, await saver.flush()]).toEqual(['conflict', 1, undefined])
  await saver.keepMine()
  expect([states.at(-1), disk().graph.name]).toEqual(['saved', 'Моё'])
  saver.edit(named('Ещё моё'))
  await outside(named('Чужое'))
  await saver.takeTheirs()
  expect([replaced.at(-1), await saver.flush()]).toEqual(['Чужое', { revision: disk().revision, digest: disk().digest }])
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
