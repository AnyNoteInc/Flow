import { useEffect, useState } from 'react'
import { Card, Chip } from '@flow/design-system'
import type { TeamOverview, TeamRun, TeamRunPhase } from '@flow/shared'
import { Hub, Inbox } from './icons'
import { clockTime, elapsed } from './queue-display'
import './overview.css'

/** The team server's slots and runs as the core last received them (S5-10). */
export function useTeamOverview() {
  const [data, set] = useState<TeamOverview | null>(null)
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let serial = 0
    const load = () => {
      const request = ++serial
      api.team.overview().then(next => { if (request === serial) set(next) }, () => { if (request === serial) set(null) })
    }
    const stop = api.on('team.runs', load)
    load()
    return () => { serial++; stop() }
  }, [])
  return data
}

export const phaseNames: Record<TeamRunPhase, string> = {
  running: 'В работе', waiting: 'Ждёт решения', completed: 'Завершён', failed: 'Ошибка', interrupted: 'Прерван', cancelled: 'Отменён',
}
const lanes = [
  { key: 'running', label: 'В работе', empty: 'Нет активных прогонов', phases: ['running'] },
  { key: 'waiting', label: 'Ожидание', empty: 'Нет ожиданий', phases: ['waiting'] },
  { key: 'ended', label: 'Завершены', empty: 'Пока нет результатов', phases: ['completed', 'failed', 'interrupted', 'cancelled'] },
] as const

function RunTile({ run, now }: { run: TeamRun; now: number }) {
  const created = Date.parse(run.createdAt)
  return <article data-status={run.phase === 'completed' ? 'completed' : run.phase} aria-label={run.name + ' · сервер команды'}>
    <div className="queue-meta">
      <span>Сервер команды</span>
      <time dateTime={run.createdAt}>{run.finishedAt ? clockTime(Date.parse(run.finishedAt)) : elapsed(now - created)}</time>
    </div>
    <strong className="queue-title">{run.name}</strong>
    <small>{run.workflowId} · Версия {run.revision} · {run.id.slice(0, 6)}</small>
    <div className="queue-state">{phaseNames[run.phase]}{run.step && ' · ' + run.step}</div>
    {run.host && <small>Машина агентов · {run.host}</small>}
    {run.card && <div className="queue-links"><a href={'#/inbox?item=' + run.card}><Inbox size={16} />К решению</a></div>}
  </article>
}

/** Runs and slots of the team server, kept apart from the local queue. */
export function TeamBoard({ data }: { data: TeamOverview }) {
  const now = Date.parse(data.checkedAt)
  const { engine, agents, totals } = data
  return <Card className="queue-board team-board" aria-label="Сервер команды">
    <header>
      <h2><Hub size={21} aria-hidden />Сервер команды</h2>
      <Chip>Место исполнения · сервер</Chip>
      <small>Обновлено в {clockTime(now)}</small>
    </header>
    <dl className="queue-stats" aria-label="Слоты сервера команды">
      <div><dt>Воркеры n8n</dt>{engine ? <>
        <dd>{engine.slots.busy}<small> / {engine.slots.total}</small></dd>
        <progress aria-label="Занято слотов воркеров" max={Math.max(engine.slots.total, 1)} value={engine.slots.busy} />
        <small>Воркеров · {engine.workers}</small></> : <><dd>—</dd><small>Ёмкость не указана</small></>}</div>
      <div><dt>Машины агентов</dt>{agents ? <>
        <dd>{agents.slots.busy}<small> / {agents.slots.total}</small></dd>
        <progress aria-label="Занято слотов машин агентов" max={Math.max(agents.slots.total, 1)} value={agents.slots.busy} />
        <small>На связи · {agents.online} из {agents.hosts}</small></> : <><dd>—</dd><small>Не подключены</small></>}</div>
      <div data-tone="wait"><dt>Ждут решения</dt><dd>{totals.waiting}</dd><small>Во «Входящих»</small></div>
      <div data-tone="ok"><dt>Завершены</dt><dd>{totals.completed}</dd><small>За 24 часа</small></div>
      <div data-tone={totals.failed + totals.interrupted ? 'error' : undefined}><dt>Ошибки и сбои</dt>
        <dd>{totals.failed + totals.interrupted}</dd><small>За 24 часа</small></div>
    </dl>
    <div className="queue-lanes team-lanes">{lanes.map(lane => {
      const rows = data.runs.filter(run => (lane.phases as readonly TeamRunPhase[]).includes(run.phase))
      return <section key={lane.key} aria-label={lane.label + ' · сервер команды'}>
        <h3>{lane.label}<span>{rows.length}</span></h3>
        {rows.length ? rows.slice(0, 6).map(run => <RunTile key={run.id} run={run} now={now} />) : <p>{lane.empty}</p>}
        {rows.length > 6 && <small>Ещё {rows.length - 6}</small>}
      </section>
    })}</div>
    <p>Прогоны ваших процессов «Команды». Решения по ним приходят во «Входящие» с пометкой «Сервер команды».</p>
  </Card>
}

/** The team server's day in the activity screen, apart from the local calendar. */
export function TeamActivity({ data }: { data: TeamOverview }) {
  const { totals } = data
  const workflows = [...data.runs.reduce((map, run) => {
    const row = map.get(run.workflowId) ?? { id: run.workflowId, name: run.name, count: 0, completed: 0, failed: 0 }
    row.count++
    if (run.phase === 'completed') row.completed++
    if (run.phase === 'failed' || run.phase === 'interrupted') row.failed++
    return map.set(run.workflowId, row)
  }, new Map<string, { id: string; name: string; count: number; completed: number; failed: number }>()).values()]
  return <Card className="team-activity" aria-label="Сервер команды · активность">
    <h2><Hub size={21} aria-hidden />Сервер команды</h2>
    <p>Прогоны на сервере не попадают в календарь этого устройства. За 24 часа:</p>
    <dl className="queue-stats">
      <div><dt>В работе</dt><dd>{totals.running}</dd></div>
      <div data-tone="wait"><dt>Ждут решения</dt><dd>{totals.waiting}</dd></div>
      <div data-tone="ok"><dt>Завершены</dt><dd>{totals.completed}</dd></div>
      <div data-tone={totals.failed + totals.interrupted ? 'error' : undefined}><dt>Ошибки и сбои</dt><dd>{totals.failed + totals.interrupted}</dd></div>
      <div><dt>Отменены</dt><dd>{totals.cancelled}</dd></div>
    </dl>
    {workflows.length > 0 && <table className="team-activity-table">
      <caption>По процессам · последние прогоны</caption>
      <thead><tr><th scope="col">Процесс</th><th scope="col">Прогоны</th><th scope="col">Завершены</th><th scope="col">Ошибки</th></tr></thead>
      <tbody>{workflows.map(row => <tr key={row.id}><th scope="row">{row.name}</th><td>{row.count}</td><td>{row.completed}</td><td>{row.failed}</td></tr>)}</tbody>
    </table>}
  </Card>
}
