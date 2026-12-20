import { useEffect, useState } from 'react'
import { Button, Card, Chip } from '@flow/design-system'
import type { OverviewEntry, QueueControl, QueueOverview } from '@flow/shared'
import { Activity, ArrowRight, CircleAlert, Clock, Monitor, Logs, Inbox, Spline } from './icons'
import { useEngine } from './engine-status'
import { names, states } from './run-labels'
import { clockTime, elapsed, observeQueue, phases, runLink, sourceLabels, timeline } from './queue-display'
import { TeamBoard, useTeamOverview } from './team-overview'
import './overview.css'

type Send = (action: QueueControl) => void
const time = (ts: number) => new Date(ts).toLocaleTimeString('ru-RU')
const workflowName = (id: string) => id === 'sentry-fix' ? 'Разбор ошибок' : id === 'engine-check' ? 'Проверка движка' : id
const lanes = [
  { key: 'queued', label: 'В очереди', empty: 'Очередь пуста' },
  { key: 'running', label: 'В работе', empty: 'Нет активных прогонов' },
  { key: 'waiting', label: 'Ожидание', empty: 'Нет ожиданий' },
  { key: 'completed', label: 'Завершены', empty: 'Пока нет результатов' },
] as const

function QueueStats({ data }: { data: QueueOverview }) {
  const { totals, draining, slots } = data
  const inUse = totals.running + draining
  return <dl className="queue-stats" aria-label="Состояние всех прогонов">
    <div><dt>Занято слотов</dt><dd>{inUse}<small> / {slots}</small></dd>
      <progress aria-label="Занято слотов" max={Math.max(inUse, slots)} value={inUse} />
      {draining > 0 && <small>Освобождается · {draining}</small>}</div>
    <div><dt>В очереди</dt><dd>{totals.queued}</dd><small>{data.paused ? 'На паузе' : 'По приоритету'}</small></div>
    <div data-tone="wait"><dt>Ждут решения</dt><dd>{totals.waiting - totals.replies}</dd>
      <small>Ждут ответа · {totals.replies}</small></div>
    <div data-tone="ok"><dt>Завершены</dt><dd>{totals.completed}</dd><small>За 24 часа</small></div>
    <div data-tone={totals.errors ? 'error' : undefined}><dt>Ошибки и сбои</dt><dd>{totals.errors}</dd><small>За 24 часа</small></div>
  </dl>
}

function Operator({ row, send, busy }: { row: OverviewEntry; send: Send; busy: boolean }) {
  const [confirm, set] = useState(false)
  const { id: runId, revision } = row
  return <div className="queue-control">
    {row.status === 'queued' && !confirm && <label>Приоритет
      <select value={row.priority} disabled={busy} onChange={e => send({ kind: 'priority', runId, revision, priority: Number(e.target.value) })}>
        {Array.from({ length: 10 }, (_, i) => <option key={i}>{9 - i}</option>)}
      </select>
    </label>}
    {confirm ? <>
      <span>Остановить этот прогон?</span>
      <Button variant="tonal" disabled={busy} onClick={() => send({ kind: 'cancel', runId, revision })}>Остановить</Button>
      <Button variant="text" onClick={() => set(false)}>Назад</Button>
    </> : <Button variant="text" disabled={busy} onClick={() => set(true)}>Отменить прогон</Button>}
  </div>
}

function Tile({ row, now, send, busy, owner }: {
  row: OverviewEntry; now: number; send: Send; busy: boolean; owner?: string
}) {
  const path = runLink(row)
  const wait = row.status === 'waiting'
  const state = wait && row.step === 'wait' ? phases.reply : wait ? phases.waiting :
    row.status === 'running' && row.step ? names[row.step] : states[row.status]
  return <article data-status={row.status} data-run-id={row.id} aria-label={row.title}>
    <div className="queue-meta">
      <span>{sourceLabels[row.source]}</span>
      <time dateTime={new Date(row.created).toISOString()} title={time(row.created)}>
        {row.ended ? clockTime(row.ended) : elapsed(now - row.created)}
      </time>
    </div>
    <a href={path} className="queue-title">{row.title}</a>
    <small>{row.project} · {row.id.slice(0, 6)}</small>
    <small title={row.workflowId}>{/^chat-[a-f0-9]{32}$/.test(row.workflowId)
      ? 'Из чата · ' + row.workflowId.slice(5, 13) : workflowName(row.workflowId)}{row.version && ' · Версия ' + row.version}</small>
    <div className="queue-state">{owner === row.id ? <><Monitor size={16} />Экран занят</> : state}</div>
    <div className="queue-links">
      {row.card && <a href={'#/inbox?item=' + row.card}><Inbox size={16} />{wait ? 'К решению' : 'Решение'}</a>}
      {row.workflowId !== 'engine-check' && <a href={'#/processes?workflow=' + row.workflowId + '&run=' + row.id}>
        <Spline size={16} />Схема</a>}
      <a href={path + '&tab=log'}><Logs size={16} />Журнал</a>
    </div>
    {row.ended === null && <Operator key={row.revision} row={row} busy={busy} send={send} />}
  </article>
}

function Timeline({ data, runs }: { data: QueueOverview; runs: OverviewEntry[] }) {
  const [limit, setLimit] = useState(8)
  const rows = timeline(data, runs)
  return <Card className="queue-timeline" aria-label="Прогоны за час">
    <h2>Параллельные прогоны за час</h2>
    <div className="queue-legend">{Object.entries(phases).map(([key, title]) =>
      <span key={key} data-phase={key}>{title}</span>)}</div>
    {rows.length === 0 ? <p>За последний час нет записанных интервалов.</p> : <>
      <div className="queue-axis">{[60, 45, 30, 15, 0].map(min =>
        <span key={min}>{min ? clockTime(data.now - min * 60_000) : 'Сейчас'}</span>)}</div>
      {rows.slice(0, limit).map(({ item, bars }) => <a className="queue-track" key={item.id} href={runLink(item)}
        title={item.title + ' · ' + item.id.slice(0, 6)}
        aria-label={item.title + ' · ' + bars.map(span => span.title).join(', ')}>
        <span>{item.title}</span><div>{bars.map(({ phase, left, right, title }, i) =>
          <i key={i} title={title} data-phase={phase} style={{ left: left + '%', right: right + '%' }} />)}</div>
      </a>)}
      {limit < rows.length && <Button variant="text" onClick={() => setLimit(limit + 12)}>Показать ещё</Button>}
    </>}
  </Card>
}

function Board({ data, send, busy }: { data: QueueOverview; send: Send; busy: boolean }) {
  const [workflow, byWorkflow] = useState('')
  const [project, byProject] = useState('')
  const [expanded, expand] = useState(false)
  const workflows = [...new Set(data.runs.map(row => row.workflowId))].sort()
  const projects = [...new Set(data.runs.map(row => row.project))].sort()
  const runs = data.runs.filter(row => (!workflow || workflow === row.workflowId) && (!project || project === row.project))
  const errors = runs.filter(run => run.status === 'failed' || run.status === 'interrupted')
  const closed = runs.filter(run => run.status === 'cancelled')
  const { screen, totals } = data
  const owner = screen && data.runs.find(row => row.id === screen.runId)
  const truncated = lanes.some(({ key }) => data.runs.filter(row => row.status === key).length < totals[key]) ||
    data.runs.filter(row => row.status === 'failed' || row.status === 'interrupted').length < totals.errors
  const more = lanes.some(({ key }) => runs.filter(row => row.status === key).length > 3) || errors.length > 3
  return <>
    <Card className="queue-board" aria-label="Очередь и прогоны">
      <header>
        <h2>Прогоны</h2>
        <select value={workflow} aria-label="Фильтр по процессу" onChange={event => byWorkflow(event.target.value)}>
          <option value="">Все процессы</option>
          {workflow && !workflows.includes(workflow) && <option value={workflow}>{workflowName(workflow)}</option>}
          {workflows.map(key => <option key={key} value={key}>{workflowName(key)}</option>)}
        </select>
        <select value={project} aria-label="Фильтр по репозиторию" onChange={event => byProject(event.target.value)}>
          <option value="">Все репозитории</option>
          {project && !projects.includes(project) && <option value={project}>{project}</option>}
          {projects.map(id => <option key={id}>{id}</option>)}
        </select>
      </header>
      <div className="queue-screen">
        <Monitor size={18} />
        {owner ? <a href={runLink(owner)}>{screen.manual ? 'Управление у вас' : 'Экран агента'} · {owner.title} · {owner.id.slice(0, 6)}</a> :
          'Экран свободен'}
        <span>Выше приоритет — раньше запуск</span>
      </div>
      <div className="queue-lanes">{lanes.map(lane => {
        const rows = runs.filter(run => run.status === lane.key)
        return <section key={lane.key} aria-label={lane.label}>
          <h3>{lane.label}<span>{rows.length}</span></h3>
          {rows.length ? rows.slice(0, expanded ? undefined : 3).map(item =>
            <Tile key={item.id} row={item} now={data.now} busy={busy} send={send} owner={screen?.runId} />)
            : <p>{lane.empty}</p>}
          {!expanded && rows.length > 3 && <small>Ещё {rows.length - 3}</small>}
        </section>
      })}</div>
      {(expanded || more) && <Button variant="text" onClick={() => expand(!expanded)}>
        {expanded ? 'Свернуть' : 'Показать остальные'}</Button>}
      {truncated && <p>Показаны первые 100 запросов в очереди и последние результаты. Счётчики выше учитывают все прогоны.</p>}
      {closed.length > 0 && <p>Отменены · {closed.length} <a href="#/processes">История прогонов</a></p>}
    </Card>
    <div className="queue-bottom">
      <Timeline data={data} runs={runs} />
      <Card className="queue-errors">
        <h2><CircleAlert size={21} />Требуют разбора</h2>
        {errors.length ? errors.slice(0, expanded ? undefined : 3).map(row => <article key={row.id}>
          <strong>{row.title}</strong>
          <small>{row.step && names[row.step] + ' · '}{states[row.status]}</small>
          <a href={runLink(row) + '&tab=log'}>Открыть журнал <ArrowRight size={16} /></a>
        </article>) : <p>За 24 часа ошибок и сбоев не было.</p>}
        <a href="#/activity">Карта активности <ArrowRight size={16} /></a>
      </Card>
    </div>
  </>
}

export function Overview({ replay, pending }: { replay: boolean; pending: number }) {
  const { status } = useEngine()
  const team = useTeamOverview()
  const [data, show] = useState<QueueOverview>()
  const [retry, refresh] = useState(0)
  const [error, fail] = useState(false)
  const [busy, block] = useState(false)
  const [changed, warn] = useState(false)
  useEffect(() => {
    if (window.flow && replay) return observeQueue(window.flow, value => { show(value); fail(false) }, () => fail(true))
  }, [replay, retry])
  async function send(command: QueueControl) {
    if (!window.flow || busy) return
    warn(false)
    block(true)
    try { await window.flow.runs.control(command) }
    catch { warn(true); refresh(i => i + 1) }
    finally { block(false) }
  }
  if (!window.flow || !replay) return <div className="queue-overview">
    <Card>Управление локальной очередью доступно в локальном тестовом режиме.</Card>
    {team && <TeamBoard data={team} />}
  </div>
  if (error) return <Card role="alert">Не удалось получить состояние прогонов. <Button onClick={() => {
    fail(false); show(undefined); refresh(i => i + 1)
  }}>Повторить</Button></Card>
  if (!data) return <p role="status">Получаем состояние очереди…</p>
  return <div className="queue-overview">
    <header>
      <Chip data-ready={status?.state === 'ready'}><Activity size={17} />{status?.state === 'ready' ? 'Движок готов' :
        status?.state === 'starting' ? 'Движок запускается' : 'Нет связи с движком'}</Chip>
      <a href="#/inbox" className="overview-inbox"><Inbox size={18}/>Ждут решения · {pending}</a>
      <span>Обновлено в {time(data.now)}</span>
      <Button variant={data.paused ? 'primary' : 'tonal'} disabled={busy}
        onClick={() => void send({ kind: 'pause', paused: !data.paused, revision: data.revision })}>
        <Clock size={18} />{data.paused ? 'Возобновить очередь' : 'Приостановить очередь'}
      </Button>
    </header>
    {data.paused && <p className="queue-paused" role="status">Новые запуски и продолжения на паузе. Начатые шаги продолжают работу.</p>}
    {changed && <p role="alert">Состояние изменилось или действие недоступно. Проверьте обновлённую очередь.</p>}
    <QueueStats data={data} />
    <Board data={data} send={send} busy={busy} />
    {team && <TeamBoard data={team} />}
  </div>
}
