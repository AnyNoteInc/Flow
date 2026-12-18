import type { FlowApi, LogLine, LogQuery, LogSource } from '@flow/shared'

const pageSize = 300
type Api = Pick<FlowApi, 'logs' | 'on'>
export interface LogPage { lines: LogLine[]; more: boolean; sources: LogSource[] }
export const logKey = (line: LogLine) => line.session + ':' + (line.seq ?? line.ts + ':' + line.event)

function matches(line: LogLine, filter: LogQuery) {
  if (filter.kind === 'run' && line.run !== filter.source) return false
  if (filter.kind === 'thread' && line.thread !== filter.source) return false
  if (filter.kind === 'process' && filter.source !== line.source) return false
  if (filter.seq && filter.seq !== line.seq) return false
  if (filter.run && filter.run !== line.run) return false
  if (filter.thread && filter.thread !== line.thread) return false
  if (filter.emitter && filter.emitter !== line.source) return false
  if (filter.repo && filter.repo !== line.data?.repo) return false
  if (filter.workflowId && filter.workflowId !== line.data?.workflowId) return false
  if (filter.level && filter.level !== line.level) return false
  return !filter.text || JSON.stringify(line).toLowerCase().includes(filter.text.toLowerCase())
}

async function sources(api: Api) {
  return (await Promise.all((['session', 'run', 'thread', 'process'] as const).map(kind => api.logs.list({ kind })))).flat()
}

// Subscribe before reading. An appended event may already be present in the
// first page. Sequence numbers are meaningful only within one session.
export function observeLog(api: Api, filter: LogQuery, limit: number, includeSources: boolean,
  publish: (page: LogPage) => void, fail: () => void) {
  let active = true
  let ready = false
  const rows = new Map<string, LogLine>()
  let entries: LogSource[] = []
  let more = false
  function render() {
    const lines = [...rows.values()].sort((left, right) => left.session === right.session && left.seq && right.seq
      ? right.seq - left.seq : Date.parse(right.ts) - Date.parse(left.ts))
    if (lines.length > limit) {
      more = true
      for (const extra of lines.splice(limit)) rows.delete(logKey(extra))
    }
    publish({ lines, more, sources: entries })
  }
  function append(line: LogLine) {
    if (!active || !matches(line, filter)) return
    rows.set(logKey(line), line)
    if (ready) render()
    else if (rows.size > limit) {
      rows.delete(rows.keys().next().value!)
      more = true
    }
  }
  const stop = filter.kind === 'run' ? api.on('run.log', append)
    : filter.kind === 'thread' || filter.kind === 'process' || filter.source === 'current' || filter.source === 'all' ? api.on('log.append', append) : undefined

  async function read() {
    let cursor: string | undefined
    let cursorSession: string | undefined
    while (active && rows.size <= limit) {
      const page = await api.logs.query({ ...filter, cursor, cursorSession })
      if (!active) return
      for (const line of page) rows.set(logKey(line), line)
      const last = page.at(-1)
      if (page.length < pageSize || !last?.seq || (String(last.seq) === cursor && last.session === cursorSession)) break
      cursor = String(last.seq)
      cursorSession = last.session
    }
  }
  const timer = setTimeout(() => {
    void Promise.all([read(), includeSources ? sources(api) : []]).then(([, list]) => {
      if (!active) return
      entries = list
      ready = true
      render()
    }, () => {
      if (!active) return
      close()
      fail()
    })
  }, filter.text || filter.repo ? 150 : 0)

  function close() {
    if (!active) return
    active = false
    clearTimeout(timer)
    stop?.()
    rows.clear()
  }
  return close
}
