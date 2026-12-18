import { useEffect, useState } from 'react'
import { Button, Card, Chip, Field } from '@flow/design-system'
import type { LogLine, LogSource } from '@flow/shared'
import { Activity, Search } from 'lucide-react'
import './logs.css'

const levels = {
  trace: 'Трассировка', debug: 'Отладка', info: 'Информация',
  warn: 'Предупреждение', error: 'Ошибка', fatal: 'Критическая ошибка',
} as const

function dateTime(ts: string) {
  return new Date(ts).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'medium' })
}

function merge(first: LogLine[], second: LogLine[]) {
  const rows = new Map([...first, ...second].map(line => [line.seq ?? line.ts + line.event, line]))
  return [...rows.values()].sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0))
}

export function Logs() {
  const [sessions, setSessions] = useState<LogSource[]>([])
  const [source, setSource] = useState('current')
  const [level, setLevel] = useState<LogLine['level'] | ''>('')
  const [search, setSearch] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [lines, setLines] = useState<LogLine[]>([])
  const [limit, setLimit] = useState(300)
  const api = window.flow
  useEffect(() => {
    if (!api) return
    let active = true
    setStatus('loading')
    setLines([])
    const live: LogLine[] = []
    const needle = search.trim().toLowerCase()
    let loading = true
    const stop = source === 'current' ? api.on('log.append', line => {
      if (level && line.level !== level) return
      if (needle && !JSON.stringify(line).toLowerCase().includes(needle)) return
      if (loading) live.push(line)
      else setLines(previous => merge([line], previous).slice(0, limit))
    }) : undefined
    const timer = setTimeout(async () => {
      try {
        const list = await api.logs.list({ kind: 'session' })
        const batch: LogLine[] = []
        while (active && batch.length < limit) {
          const last = batch.at(-1)?.seq
          const rows = await api.logs.query({
            source, text: needle || undefined, level: level || undefined, cursor: last ? String(last) : undefined,
          })
          batch.push(...rows)
          if (rows.length < 300 || !rows.at(-1)?.seq || last === rows.at(-1)?.seq) break
        }
        if (!active) return
        setSessions(list)
        setLines(merge(live, batch).slice(0, limit))
        setStatus('ready')
      } catch {
        if (active) setStatus('error')
      } finally {
        loading = false
      }
    }, needle ? 150 : 0)
    return () => { active = false; clearTimeout(timer); stop?.() }
  }, [api, source, level, search, attempt, limit])

  if (!api) return <Card>Журналы доступны в настольном приложении «Поток».</Card>
  return (
    <Card className="log-book">
      <header>
        <h2>События приложения</h2>
        {source === 'current' && status === 'ready' && <Chip><Activity size={14} aria-hidden />В реальном времени</Chip>}
      </header>
      <div className="log-filters">
        <select aria-label="Сеанс" value={source} onChange={event => { setSource(event.target.value); setLimit(300) }}>
          <option value="current">Текущий сеанс</option>
          {sessions.slice(1).map(item =>
            <option key={item.id} value={item.id}>{item.updatedAt && dateTime(item.updatedAt)} · {item.id.slice(0, 6)}</option>)}
        </select>
        <select aria-label="Уровень события" value={level} onChange={event => {
          setLevel(event.target.value as LogLine['level'] | ''); setLimit(300)
        }}>
          <option value="">Все уровни</option>
          {Object.entries(levels).map(([key, value]) => <option key={key} value={key}>{value}</option>)}
        </select>
        <label>
          <Search size={17} aria-hidden />
          <Field type="search" aria-label="Поиск по журналу" placeholder="Поиск по журналу" value={search}
            onChange={event => { setSearch(event.target.value); setLimit(300) }} />
        </label>
      </div>
      {status === 'loading' && <p role="status">Загружаем события…</p>}
      {status === 'error' && <div role="alert">
        <p>Не удалось прочитать журнал.</p><Button onClick={() => setAttempt(attempt + 1)}>Повторить</Button>
      </div>}
      {status === 'ready' && (!lines.length ? <p role="status">Нет событий по выбранным фильтрам.</p> : (
        <ol>
          {lines.map(line =>
            <li key={line.seq ?? line.ts + line.event}>
              <time dateTime={line.ts}>{dateTime(line.ts)}</time>
              <span className="log-level" data-level={line.level}>{levels[line.level]}</span>
              <div>
                <strong>{line.msg}</strong><code>{line.source} · {line.event}</code>
                {line.data && <details><summary>Подробности</summary><pre>{JSON.stringify(line.data, null, 2)}</pre></details>}
              </div>
            </li>)}
        </ol>
      ))}
      {lines.length >= limit && <Button onClick={() => setLimit(limit + 300)}>Показать более ранние события</Button>}
    </Card>
  )
}
