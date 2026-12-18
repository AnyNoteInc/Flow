import { useEffect, useState } from 'react'
import { Button, Card, Chip, Field } from '@flow/design-system'
import type { LogLine, LogSource } from '@flow/shared'
import { Activity, ArrowRight, Search, Tune } from './icons'
import { logKey, observeLog, type LogPage } from './log-feed'
import './logs.css'

const levels = {
  trace: 'Трассировка', debug: 'Отладка', info: 'Информация',
  warn: 'Предупреждение', error: 'Ошибка', fatal: 'Критическая ошибка',
} as const
const groups = { session: 'Прошлые сеансы', run: 'Прогоны', thread: 'Треды Codex' }
const emitters = {
  core: 'Ядро', engine: 'Движок', 'codex-host': 'Codex', n8n: 'n8n',
  connectors: 'Подключения', 'mcp-gateway': 'Сервер MCP',
}

function dateTime(ts: string) {
  return new Date(ts).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'medium' })
}

function JournalOptions({ entries }: { entries: LogSource[] }) {
  return <>
    <option value="current">Текущий сеанс</option>
    {Object.entries(groups).map(([kind, title]) => {
      const items = entries.filter(item => item.kind === kind).slice(kind === 'session' ? 1 : 0)
      return items.length > 0 && <optgroup key={kind} label={title}>
        {items.map(item => <option key={item.id} value={kind + ':' + item.id}>
          {item.updatedAt && dateTime(item.updatedAt)} · {item.id.slice(0, 8)}
        </option>)}
      </optgroup>
    })}
  </>
}

function EventRow({ line, inThread }: { line: LogLine; inThread: boolean }) {
  const step = line.data?.stepId
  const validStep = typeof step === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(step)
  const link = line.run && '#/processes?run=' + line.run + (validStep ? '&step=' + step : '')
  return <li>
    <time dateTime={line.ts}>{dateTime(line.ts)}</time>
    <span className="log-level" data-level={line.level}>{levels[line.level]}</span>
    <div className="log-summary">
      {link ? <a href={link} className="log-event">{line.msg}<ArrowRight size={16} /></a> : <strong>{line.msg}</strong>}
      <code>{line.source} · {line.event}</code>
      {line.thread && !inThread && <a className="thread-link" href={'#/logs?thread=' + line.thread}>
        Тред Codex · {line.thread.slice(0, 8)}
      </a>}
    </div>
    {line.data && <details><summary>Подробности</summary><pre>{JSON.stringify(line.data, null, 2)}</pre></details>}
  </li>
}

export function Logs({ run, thread, finished }: { run?: string; thread?: string; finished?: boolean }) {
  const [selected, choose] = useState(thread ? 'thread:' + thread : 'current')
  const [level, setLevel] = useState<LogLine['level'] | ''>('')
  const [search, setSearch] = useState('')
  const [expanded, expand] = useState(false)
  const [repo, setRepo] = useState('')
  const [workflowId, setWorkflow] = useState('')
  const [emitter, setEmitter] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [page, setPage] = useState<LogPage>({ lines: [], more: false, sources: [] })
  const [limit, setLimit] = useState(300)
  const api = window.flow
  const kind = run || selected.startsWith('run:') ? 'run' : selected.startsWith('thread:') ? 'thread' : 'session'
  const source = run ?? selected.slice(selected.indexOf(':') + 1)
  const extras = [repo.trim(), workflowId, emitter].filter(Boolean).length
  const live = source === 'current' || (run && !finished)
  useEffect(() => {
    if (!api) return
    setStatus('loading')
    return observeLog(api, {
      kind, source, level: level || undefined, emitter: emitter || undefined, text: search.trim() || undefined,
      repo: repo.trim() || undefined, workflowId: workflowId || undefined,
    }, limit, !run, result => { setPage(result); setStatus('ready') }, () => setStatus('error'))
  }, [api, kind, source, run, level, emitter, search, repo, workflowId, attempt, limit])

  function resetFilters() {
    setSearch(''); setLevel(''); setRepo(''); setWorkflow(''); setEmitter(''); setLimit(300)
  }

  if (!api) return <Card>Журналы доступны в настольном приложении «Поток».</Card>
  const Frame = run ? 'section' : Card
  return (
    <Frame className="log-book" aria-label={run ? 'Журнал прогона' : 'Журналы приложения'}>
      <div className="log-title">
        {run ? <h3>События прогона</h3> : <h2>{kind === 'thread' ? 'Тред Codex' :
          kind === 'run' ? 'События прогона' : 'События приложения'}</h2>}
        {status === 'ready' && (live ? <Chip data-live><Activity size={15} aria-hidden />В реальном времени</Chip> :
          <Chip>Событий · {page.lines.length}{page.more && '+'}</Chip>)}
      </div>
      <div className="log-filters">
        {!run && <select aria-label="Журнал" value={selected} onChange={event => { choose(event.target.value); setLimit(300) }}>
          <JournalOptions entries={page.sources} />
        </select>}
        <select aria-label="Уровень события" value={level} onChange={event => {
          setLevel(event.target.value as LogLine['level'] | ''); setLimit(300)
        }}>
          <option value="">Все уровни</option>
          {Object.entries(levels).map(([key, value]) => <option key={key} value={key}>{value}</option>)}
        </select>
        <label>
          <Search size={18} aria-hidden />
          <Field type="search" aria-label="Поиск по журналу" placeholder="Поиск по журналу" value={search} maxLength={512}
            onChange={event => { setSearch(event.target.value); setLimit(300) }} />
        </label>
        <Button variant={expanded || extras ? 'tonal' : 'secondary'} aria-expanded={expanded} onClick={() => expand(!expanded)}>
          <Tune size={20} />Фильтры{extras > 0 && ' · ' + extras}
        </Button>
      </div>
      {expanded && <div className="log-filters">
        <select aria-label="Источник события" value={emitter} onChange={event => { setEmitter(event.target.value); setLimit(300) }}>
          <option value="">Все источники</option>
          {Object.entries(emitters).map(([key, value]) => <option key={key} value={key}>{value}</option>)}
        </select>
        {!run && <select aria-label="Процесс" value={workflowId} onChange={event => { setWorkflow(event.target.value); setLimit(300) }}>
          <option value="">Все процессы</option>
          <option value="sentry-fix">Разбор ошибок</option>
          <option value="engine-check">Проверка движка</option>
        </select>}
        <Field aria-label="Репозиторий" placeholder="Репозиторий" value={repo} maxLength={256}
          onChange={event => { setRepo(event.target.value); setLimit(300) }} />
        <Button variant="text" onClick={resetFilters}>Сбросить</Button>
      </div>}
      {status === 'loading' && <p role="status">Загружаем события…</p>}
      {status === 'error' && <div role="alert">
        <p>Не удалось прочитать журнал.</p><Button onClick={() => setAttempt(attempt + 1)}>Повторить</Button>
      </div>}
      {status === 'ready' && (!page.lines.length ? <p role="status">Нет событий по выбранным фильтрам.</p> : (
        <ol>
          {page.lines.map(line => <EventRow key={logKey(line)} line={line} inThread={kind === 'thread'} />)}
        </ol>
      ))}
      {status === 'ready' && page.more && <Button onClick={() => setLimit(limit + 300)}>Показать более ранние события</Button>}
    </Frame>
  )
}
