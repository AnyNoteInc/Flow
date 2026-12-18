import { expect, it, vi } from 'vitest'
import type { FlowApi, OverviewEntry, QueueOverview } from '@flow/shared'
import { observeQueue, timeline } from './queue-display'

it('clips to the last hour and distinguishes an external reply from time in an agent slot', () => {
  const now = 6_000_000
  const data = { now, periods: [
    { runId: 'past', since: 1, until: 1200, phase: 'running' },
    { runId: 'work', since: 100, until: now - 1_800_000, phase: 'running' },
    { runId: 'work', since: now - 1_800_000, until: null, phase: 'reply' },
  ] } as QueueOverview
  const rows = timeline(data, [{ id: 'work' }, { id: 'past' }] as OverviewEntry[])
  expect(rows).toHaveLength(1)
  expect(rows[0]!.bars).toMatchObject([{ phase: 'running', left: 0, right: 50 }, { phase: 'reply', left: 50, right: 0 }])
  expect(timeline(data, [])).toEqual([])
})

it('coalesces invalidations, discards stale reads and unsubscribes after switching views', async () => {
  const take = vi.fn()
  const fail = vi.fn()
  const listeners: (() => void)[] = []
  const off = vi.fn()
  let done!: (value: QueueOverview) => void
  let reject!: (error: Error) => void
  const open = new Promise<QueueOverview>(resolve => { done = resolve })
  const later = new Promise<QueueOverview>((_resolve, fail) => { reject = fail })
  const overview = vi.fn().mockReturnValueOnce(open).mockResolvedValueOnce({ now: 25 }).mockReturnValue(later)
  const close = observeQueue({ runs: { overview }, on: (_: string, listener: () => void) => {
    listeners.push(listener)
    return off
  } } as unknown as FlowApi, take, fail)
  for (const notify of listeners) notify()
  expect(overview).toHaveBeenCalledOnce()
  done({ now: 10 } as QueueOverview)
  await vi.waitFor(() => expect(take).toHaveBeenCalledWith({ now: 25 }))
  expect(take).toHaveBeenCalledOnce()
  listeners[0]!()
  close()
  reject(new Error('Closed'))
  await Promise.resolve()
  expect(off).toHaveBeenCalledTimes(listeners.length)
  expect(fail).not.toHaveBeenCalled()
})
