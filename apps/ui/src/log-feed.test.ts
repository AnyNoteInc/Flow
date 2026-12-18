import type { FlowApi, LogLine, LogQuery } from '@flow/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { observeLog, type LogPage } from './log-feed'

const run = '10000000-0000-4000-a000-000000000000'
const thread = '20000000-0000-4000-a000-000000000000'
const session = '30000000-0000-4000-a000-000000000000'
function row(seq: number, fields: Partial<LogLine> = {}): LogLine {
  return {
    session, seq, ts: new Date(1700000000000 + seq).toISOString(), source: 'engine', run, thread,
    event: 'step.review.completed', msg: 'Ревью закончено', level: 'info',
    data: { repo: 'billing', workflowId: 'sentry-fix' }, ...fields,
  }
}

function feed(filter: LogQuery = { source: 'current' }, includeSources = true, limit = 300) {
  let append: (line: LogLine) => void = () => { throw Error('No listener') }
  const stop = vi.fn()
  const on = vi.fn((_name: string, listener: typeof append) => { append = listener; return stop })
  const query = vi.fn<(query: LogQuery) => Promise<LogLine[]>>().mockResolvedValue([])
  const list = vi.fn(async ({ kind }: { kind: string }) => [{ id: session, kind }])
  const api = { on, logs: { query, list } } as unknown as Pick<FlowApi, 'logs' | 'on'>
  const publish = vi.fn<(page: LogPage) => void>()
  const fail = vi.fn()
  const close = observeLog(api, filter, limit, includeSources, publish, fail)
  return { publish, close, query, list, on, stop, fail, send: (line: LogLine) => append(line) }
}

describe('log subscriptions', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it.each(['query', 'list'] as const)('closes the feed when %s fails and discards already queued events', async operation => {
    const f = feed()
    f[operation].mockRejectedValueOnce(new Error('unavailable'))
    f.send(row(1))
    await vi.runAllTimersAsync()
    expect(f.fail).toHaveBeenCalledOnce()
    expect(f.stop).toHaveBeenCalledOnce()
    f.send(row(2))
    f.close()
    expect(f.stop).toHaveBeenCalledOnce()
    expect(f.publish).not.toHaveBeenCalled()
  })

  it('deduplicates concurrent live and stored rows, preserving equal numbers across sessions', async () => {
    const f = feed({ source: run, kind: 'run' }, false)
    expect(f.on).toHaveBeenCalledWith('run.log', expect.any(Function))
    const old = row(1, { session: thread, ts: new Date(0).toISOString() })
    f.query.mockResolvedValueOnce([row(1), old])
    f.send(row(2))
    f.send(row(1))
    await vi.runAllTimersAsync()
    expect(f.publish).toHaveBeenCalledWith({ lines: [row(2), row(1), old], sources: [], more: false })
    expect(f.list).not.toHaveBeenCalled()
    f.send(row(3, { run: thread }))
    expect(f.publish).toHaveBeenCalledTimes(1)
    f.send(row(3))
    expect(f.publish).toHaveBeenLastCalledWith({ lines: [row(3), row(2), row(1), old], sources: [], more: false })
    f.close()
  })

  it('applies the same scoped filters to live thread events', async () => {
    const f = feed({ kind: 'thread', source: thread, run, level: 'info', text: 'ревью', repo: 'billing',
      emitter: 'engine', workflowId: 'sentry-fix' })
    await vi.runAllTimersAsync()
    expect(f.on).toHaveBeenCalledWith('log.append', expect.any(Function))
    const cases: Partial<LogLine>[] = [{ thread: session }, { run: session }, { level: 'warn' }, { msg: 'Другой шаг' },
      { source: 'core' }, { data: { repo: 'billing' } }, { data: { workflowId: 'sentry-fix' } }]
    for (const wrong of cases) f.send(row(2, wrong))
    expect(f.publish).toHaveBeenCalledOnce()
    f.send(row(3))
    expect(f.publish.mock.lastCall?.[0].lines).toEqual([row(3)])
    f.close()
  })

  it('pages by both sequence and session and does not subscribe to past sessions', async () => {
    const f = feed({ kind: 'session', source: session }, false, 301)
    f.query.mockResolvedValueOnce(Array.from({ length: 300 }, (_, i) => row(302 - i)))
    f.query.mockResolvedValueOnce([row(2), row(1)])
    await vi.runAllTimersAsync()
    expect(f.on).not.toHaveBeenCalled()
    expect(f.query.mock.lastCall?.[0]).toMatchObject({ cursor: '3', cursorSession: session })
    const page = f.publish.mock.lastCall?.[0]
    expect(page?.more).toBe(true)
    expect(page?.lines).toHaveLength(301)
    expect(page?.lines.at(-1)).toEqual(row(2))
    f.close()
  })

  it('ignores a previous selection that resolves after the feed closes', async () => {
    const f = feed()
    let resolve!: (value: LogLine[]) => void
    f.query.mockReturnValueOnce(new Promise(done => { resolve = done }))
    await vi.runAllTimersAsync()
    f.close()
    resolve([row(1)])
    await vi.runAllTimersAsync()
    expect(f.publish).not.toHaveBeenCalled()
    expect(f.fail).not.toHaveBeenCalled()
  })
})

it('streams only the selected service and allows a tail spanning all sessions', async () => {
  vi.useFakeTimers()
  try {
    const scoped = feed({ source: 'engine', kind: 'process' })
    const all = feed({ source: 'all' })
    await vi.runAllTimersAsync()
    for (const f of [scoped, all]) {
      f.send(row(1))
      f.send(row(2, { source: 'core' }))
      f.close()
    }
    expect(scoped.publish.mock.lastCall?.[0].lines.map(line => line.seq)).toEqual([1])
    expect(all.publish.mock.lastCall?.[0].lines.map(line => line.seq)).toEqual([2, 1])
  } finally { vi.useRealTimers() }
})
