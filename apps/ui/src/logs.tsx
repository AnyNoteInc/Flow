import { Remember } from './memory-review'
import { useEffect, useState } from 'react'
import { Button, Card, Chip, Field } from '@flow/design-system'
import type { LogLine, LogSource, WorkflowSummary } from '@flow/shared'
import { Activity, ArrowRight, Download, Search, Tune } from './icons'
import { logKey, observeLog, type LogPage } from './log-feed'
import './logs.css'

const levels = {
  trace: 'Трассировка', debug: 'Отладка', info: 'Информация',
  warn: 'Предупреждение', error: 'Ошибка', fatal: 'Критическая ошибка',
} as const
const groups = { session: 'Прошлые сеансы', run: 'Прогоны', thread: 'Треды Codex', process: 'Служебные процессы' }
const emitters = {
  core: 'Ядро', engine: 'Движок', 'codex-host': 'Codex', n8n: 'n8n',
  connectors: 'Подключения', 'mcp-gateway': 'Сервер MCP',
}

function dateTime(ts: string) {
  return new Date(ts).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'medium' })
}

function JournalOptions({ entries, selected }: { entries: LogSource[]; selected: string }) {
  return <>
    <option value="current">Текущий сеанс</option>
    <option value="all">Все сеансы</option>
    {Object.entries(groups).map(([kind, title]) => {
      const items = entries.filter(item => item.kind === kind)
        .filter((item, i) => kind !== 'session' || i !== 0 || selected === 'session:' + item.id)
      return items.length > 0 && <optgroup key={kind} label={title}>
        {items.map(item => <option key={item.id} value={kind + ':' + item.id}>
          {item.archived && 'Архив · '}{kind === 'process' ? item.id : (item.updatedAt ? dateTime(item.updatedAt) + ' · ' : '') + item.id.slice(0, 8)}
        </option>)}
      </optgroup>
    })}
  </>
}

function EventRow({ line, inThread }: { line: LogLine; inThread: boolean }) {
  const fact=line.data?.fact
  const message=fact && typeof fact==='object' && 'audience' in fact && 'itemId' in fact && typeof fact.itemId==='string' ? fact.itemId : undefined
  const step = line.data?.stepId
  const card = line.data?.itemId ?? line.data?.cardId
  const validStep = typeof step === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(step)
  const link = line.run && '#/processes?run=' + line.run + (validStep ? '&step=' + step : '')
  return <li>
    <time dateTime={line.ts}>{dateTime(line.ts)}</time>
    <span className="log-level" data-level={line.level}>{levels[line.level]}</span>
    <div className="log-summary">
      {link ? <a href={link} className="log-event">{line.msg}<ArrowRight size={16} /></a> : <strong>{line.msg}</strong>}
      <code>{line.source} · {line.event}</code>
      {line.run && line.seq && <Remember origin={{ kind: 'log', run: line.run, seq: line.seq, session: line.session }} text={line.msg} />}
      {typeof card === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(card) &&
        <a className="thread-link" href={'#/inbox?item=' + card}>Решение во «Входящих»</a>}
      {message && <a className="thread-link" href={'#/inbox/messages?item='+encodeURIComponent(message)}>Открыть решение в беседе</a>}
      {line.thread && !inThread && <a className="thread-link" href={'#/logs?thread=' + line.thread}>
        Тред Codex · {line.thread.slice(0, 8)}
      </a>}
    </div>
    {line.data && <details><summary>Подробности</summary><pre>{JSON.stringify(line.data, null, 2)}</pre></details>}
  </li>
}

function Support({ source }: { source: string }) {
  const [state, set] = useState('')
  const [folderError, failed] = useState(false)
  return <>
    <Button variant="tonal" disabled={state === 'pending'} onClick={async () => {
      set('pending')
      try { set(await window.flow!.logs.exportForSupport(source)) } catch { set('failed') }
    }}><Download size={18} />{state === 'pending' ? 'Сохраняем…' : 'Сохранить для поддержки'}</Button>
    {state && state !== 'pending' && <div className="log-export" role={state === 'failed' ? 'alert' : 'status'}>
      {state === 'failed' ? 'Не удалось сохранить сеанс. Проверьте папку журналов и размер сеанса (до 64 МБ).' :
        <>Архив сохранён локально в папке «Потока». <code>{state}</code>
          <Button variant="text" onClick={() => {
            failed(false)
            window.flow!.config.openFolder().catch(() => failed(true))
          }}>Открыть папку «Потока»</Button>
          {folderError && <span role="alert">Не удалось открыть папку.</span>}
        </>}
    </div>}
  </>
}

export function Logs({ run, thread, finished, session, sequence }: {
  run?: string; thread?: string; finished?: boolean; session?: string; sequence?: number
}) {
  const [selected, choose] = useState(thread ? 'thread:' + thread : session ? 'session:' + session : 'current')
  const [seq, setSeq] = useState(sequence)
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([])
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
  const kind = run || selected.startsWith('run:') ? 'run' : selected.startsWith('thread:') ? 'thread' :
    selected.startsWith('process:') ? 'process' : 'session'
  const source = run ?? selected.slice(selected.indexOf(':') + 1)
  const extras = [repo.trim(), workflowId, emitter].filter(Boolean).length
  const live = source === 'current' || source === 'all' || kind === 'process' || (run && !finished)
  useEffect(() => {
    if (!api || run) return
    let ticket = 0
    const refresh = () => {
      const id = ++ticket
      api.workflows.list().then(rows => { if (ticket === id) setWorkflows(rows) }, () => {})
    }
    const stop = api.on('workflows.changed', refresh)
    refresh()
    return () => { ++ticket; stop() }
  }, [api, run])
  useEffect(() => {
    if (!api) return
    setStatus('loading')
    return observeLog(api, {
      kind, source, seq, level: level || undefined, emitter: emitter || undefined, text: search.trim() || undefined,
      repo: repo.trim() || undefined, workflowId: workflowId || undefined,
    }, limit, !run, result => { setPage(result); setStatus('ready') }, () => setStatus('error'))
  }, [api, kind, source, seq, run, level, emitter, search, repo, workflowId, attempt, limit])

  function resetFilters() {
    setSearch(''); setLevel(''); setRepo(''); setWorkflow(''); setEmitter(''); setLimit(300)
  }

  if (!api) return <Card>Журналы доступны в настольном приложении «Поток».</Card>
  const Frame = run ? 'section' : Card
  return (
    <Frame className="log-book" aria-label={run ? 'Журнал прогона' : 'Журналы приложения'}>
      <div className="log-title">
        {run ? <h3>События прогона</h3> : <h2>{kind === 'thread' ? 'Тред Codex' :
          kind === 'run' ? 'События прогона' : kind === 'process' ? 'Служебный процесс' : 'События приложения'}</h2>}
        {status === 'ready' && (live ? <Chip data-live><Activity size={15} aria-hidden />В реальном времени</Chip> :
          <Chip>Событий · {page.lines.length}{page.more && '+'}</Chip>)}
        {kind === 'session' && source !== 'all' && <Support key={source} source={source} />}
      </div>
      {seq !== undefined && <Button variant="text" onClick={() => setSeq(undefined)}>Все события этого сеанса</Button>}
      <div className="log-filters">
        {!run && <select aria-label="Журнал" value={selected} onChange={event => { choose(event.target.value); setSeq(undefined); setLimit(300) }}>
          <JournalOptions entries={page.sources} selected={selected} />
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
          {workflows.map(item => <option value={item.id} key={item.id}>{item.name} · {item.id}</option>)}
          {!workflows.some(item => item.id === 'sentry-fix') && <option value="sentry-fix">Разбор ошибок</option>}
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
