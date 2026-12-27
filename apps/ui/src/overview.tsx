import { useEffect, useState } from 'react'
import { Button, Card, Chip, Option, Select } from '@flow/design-system'
import type { OverviewEntry, QueueControl, QueueOverview } from '@flow/shared'
import { Activity, ArrowRight, CircleAlert, Clock, Monitor, Logs, Inbox, Spline } from './icons'
import { useEngine } from './engine-status'
import { names, states } from './run-labels'
import { clockTime, elapsed, observeQueue, phases, runLink, sourceLabels } from './queue-display'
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

function Operator({ row, send, busy }: { row: OverviewEntry; send: Send; busy: boolean }) {
  const [confirm, set] = useState(false)
  const { id: runId, revision } = row
  return <div className="queue-control">
    {row.status === 'queued' && !confirm && <label>Приоритет
      <Select value={row.priority} disabled={busy} onChange={next => send({ kind: 'priority', runId, revision, priority: Number(next) })}>
        {Array.from({ length: 10 }, (_, i) => <Option key={i}>{9 - i}</Option>)}
      </Select>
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
        <Select value={workflow} aria-label="Фильтр по процессу" onChange={next => byWorkflow(next)}>
          <Option value="">Все процессы</Option>
          {workflow && !workflows.includes(workflow) && <Option value={workflow}>{workflowName(workflow)}</Option>}
          {workflows.map(key => <Option key={key} value={key}>{workflowName(key)}</Option>)}
        </Select>
        <Select value={project} aria-label="Фильтр по репозиторию" onChange={next => byProject(next)}>
          <Option value="">Все репозитории</Option>
          {project && !projects.includes(project) && <Option value={project}>{project}</Option>}
          {projects.map(id => <Option key={id}>{id}</Option>)}
        </Select>
      </header>
      {owner && <div className="queue-screen">
        <Monitor size={18} />
        <a href={runLink(owner)}>{screen.manual ? 'Управление у вас' : 'Экран агента'} · {owner.title} · {owner.id.slice(0, 6)}</a>
      </div>}
      <div className="queue-lanes">{lanes.map(lane => {
        const rows = runs.filter(run => run.status === lane.key)
        return <section key={lane.key} aria-label={lane.label}>
          <h3>{lane.label}<span>{workflow || project ? rows.length : totals[lane.key]}{lane.key === 'running' && ' из ' + data.slots}</span></h3>
          {rows.length ? rows.slice(0, expanded ? undefined : 3).map(item =>
            <Tile key={item.id} row={item} now={data.now} busy={busy} send={send} owner={screen?.runId} />)
            : <p>{lane.empty}</p>}
          {!expanded && rows.length > 3 && <small>Ещё {rows.length - 3}</small>}
        </section>
      })}</div>
      {(expanded || more) && <Button variant="text" onClick={() => expand(!expanded)}>
        {expanded ? 'Свернуть' : 'Показать остальные'}</Button>}
      {truncated && <p>Показаны первые 100 запросов в очереди и последние результаты. Числа в колонках учитывают все прогоны.</p>}
      {closed.length > 0 && <p>Отменены · {closed.length}</p>}
    </Card>
    {errors.length > 0 && <Card className="queue-errors">
        <h2><CircleAlert size={21} />Требуют разбора</h2>
        {errors.slice(0, expanded ? undefined : 3).map(row => <article key={row.id}>
          <strong>{row.title}</strong>
          <small>{row.step && names[row.step] + ' · '}{states[row.status]}</small>
          <a href={runLink(row) + '&tab=log'}>Открыть журнал <ArrowRight size={16} /></a>
        </article>)}
    </Card>}
  </>
}

export function Overview({ available }: { available: boolean }) {
  const { status } = useEngine()
  const team = useTeamOverview()
  const [data, show] = useState<QueueOverview>()
  const [retry, refresh] = useState(0)
  const [error, fail] = useState(false)
  const [busy, block] = useState(false)
  const [changed, warn] = useState(false)
  useEffect(() => {
    if (window.flow && available) return observeQueue(window.flow, value => { show(value); fail(false) }, () => fail(true))
  }, [available, retry])
  async function send(command: QueueControl) {
    if (!window.flow || busy) return
    warn(false)
    block(true)
    try { await window.flow.runs.control(command) }
    catch { warn(true); refresh(i => i + 1) }
    finally { block(false) }
  }
  if (!window.flow || !available) return <div className="queue-overview">
    <Card>Управление очередью недоступно в этом режиме.</Card>
    {team && <TeamBoard data={team} />}
  </div>
  if (error) return <Card role="alert">Не удалось получить состояние прогонов. <Button onClick={() => {
    fail(false); show(undefined); refresh(i => i + 1)
  }}>Повторить</Button></Card>
  if (!data) return <p role="status">Получаем состояние очереди…</p>
  return <div className="queue-overview">
    <header>
      {status?.state !== 'ready' && <Chip><Activity size={17} />{status?.state === 'starting' ? 'Движок запускается' : 'Нет связи с движком'}</Chip>}
      <Button variant={data.paused ? 'primary' : 'tonal'} disabled={busy}
        onClick={() => void send({ kind: 'pause', paused: !data.paused, revision: data.revision })}>
        <Clock size={18} />{data.paused ? 'Возобновить очередь' : 'Приостановить очередь'}
      </Button>
    </header>
    {data.paused && <p className="queue-paused" role="status">Новые запуски и продолжения на паузе. Начатые шаги продолжают работу.</p>}
    {changed && <p role="alert">Состояние изменилось или действие недоступно. Проверьте обновлённую очередь.</p>}
    <Board data={data} send={send} busy={busy} />
    {team && <TeamBoard data={team} />}
  </div>
}
