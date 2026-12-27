import { expect, it, vi } from 'vitest'
import type { FlowApi, QueueOverview } from '@flow/shared'
import { observeQueue } from './queue-display'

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
