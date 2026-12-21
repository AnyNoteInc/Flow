import { useEffect, useState } from 'react'
import type { QueueOverview, ScheduleView } from '@flow/shared'
import { observeQueue, runLink } from './queue-display'
import { names } from './run-labels'
import { workflowLink } from './routes'

const when = (date: string) => new Date(date).toLocaleString('ru-RU', { weekday: 'short', hour: '2-digit', minute: '2-digit' })

/** What an empty session shows: what works now, what waits for the person and what starts next. */
export function Briefing({ pending }: { pending: number }) {
  const [queue, setQueue] = useState<QueueOverview>()
  const [plans, setPlans] = useState<ScheduleView[]>()
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let serial = 0
    const read = () => {
      const ticket = ++serial
      api.schedules.list().then(next => { if (ticket === serial) setPlans(next) }, () => { if (ticket === serial) setPlans([]) })
    }
    const stop = [observeQueue(api, setQueue, () => setQueue(undefined)), api.on('schedules.changed', read)]
    read()
    return () => { serial++; stop.forEach(off => off()) }
  }, [])
  const working = queue?.runs.filter(run => run.status === 'running') ?? []
  const waiting = queue?.runs.filter(run => run.status === 'waiting' && run.card) ?? []
  const next = (plans ?? []).flatMap(plan => plan.enabled && plan.available && plan.next[0] ? [{ ...plan, at: plan.next[0] }] : [])
    .sort((a, b) => a.at.localeCompare(b.at))
  return <div className="briefing" aria-label="Сводка" role="group">
    <section aria-label="Сейчас работают">
      <h3>Сейчас работают</h3>
      {working.slice(0, 3).map(run => <a key={run.id} href={runLink(run)}>{run.title}<small>{run.step ? names[run.step] : run.project}</small></a>)}
      {!working.length && <p>Активных прогонов нет</p>}
      {working.length > 3 && <a href="#/processes/runs">Ещё {working.length - 3}</a>}
    </section>
    <section aria-label="Ждут вас" data-waiting={pending > 0 || undefined}>
      <h3>Ждут вас</h3>
      {waiting.slice(0, 2).map(run => <a key={run.id} href={'#/inbox?item=' + run.card}>{run.title}<small>{run.project}</small></a>)}
      {pending > 0 ? <a href="#/inbox">Всего решений: {pending}</a> : <p>Решений нет</p>}
    </section>
    <section aria-label="Дальше по расписанию">
      <h3>Дальше по расписанию</h3>
      {next.slice(0, 3).map(plan => <a key={plan.activation} href={workflowLink(plan.workflowId)}>{plan.name}<small>{when(plan.at)}</small></a>)}
      {!next.length && <p>Запусков не запланировано</p>}
      {next.length > 3 && <a href="#/processes/schedule">Всё расписание</a>}
    </section>
  </div>
}
