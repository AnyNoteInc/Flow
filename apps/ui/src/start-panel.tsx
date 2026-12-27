import { useEffect, useState } from 'react'
import { Field, Option, SearchSelect, Select, Switch } from '@flow/design-system'
import { removedTrigger, scheduleTrigger, triggerCatalog, type RunDetail, type ScheduleTrigger, type WorkflowTrigger } from '@flow/shared'
import { runTitle } from './last-run'
import { workflowLink } from './routes'
import { SidePanel } from './side-panel'
import { Setting } from './step-panel'
import { planCron, schedulePlan, type SchedulePlan } from './trigger-text'
import { triggerIcons } from './workflow-canvas'

const local = Intl.DateTimeFormat().resolvedOptions().timeZone
const zones = [...new Set([local, 'Europe/Moscow', 'UTC', ...Intl.supportedValuesOf('timeZone')])].map(value => ({ value, label: value.replaceAll('_', ' ') + (value === local ? ' · этот Mac' : '') }))
const morning: ScheduleTrigger = { kind: 'schedule', cron: '0 9 * * 1-5', timeZone: local, catchUp: true }
export function showTime(date: string, timeZone: string) {
  return new Date(date).toLocaleString('ru-RU', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone })
}
type Update = (trigger: WorkflowTrigger, mark?: string) => void

function ScheduleFields({ trigger, update, seal }: { trigger: ScheduleTrigger; update?: Update; seal?: () => void }) {
  const exact = schedulePlan(trigger.cron)
  // «Своё выражение» stays chosen while the expression happens to be one of the plain ones.
  const [custom, setCustom] = useState(false)
  const plan: SchedulePlan = custom ? 'custom' : exact.plan
  const [preview, setPreview] = useState<{ source: string; dates: string[] }>()
  const key = JSON.stringify([trigger.cron, trigger.timeZone])
  useEffect(() => {
    let active = true
    const show = (dates: string[]) => { if (active) setPreview({ source: key, dates }) }
    const parsed = scheduleTrigger.safeParse(trigger)
    if (!parsed.success) { show([]); return }
    const timer = setTimeout(() => { window.flow?.schedules.preview(parsed.data).then(show, () => show([])) }, 160)
    return () => { active = false; clearTimeout(timer) }
    // Only the dates depend on it: the other fields leave them as they are.
  }, [key])
  const dates = preview?.source === key ? preview.dates : undefined
  return <>
    <Setting label="Как часто">
      <Select className="flow-field" value={plan} disabled={!update} onChange={next => {
        setCustom(next === 'custom')
        if (next !== 'custom') update?.({ ...trigger, cron: planCron(next as 'daily', exact.time) })
      }}>
        <Option value="weekdays">По будням</Option><Option value="daily">Каждый день</Option><Option value="hourly">Каждый час</Option>
        <Option value="custom">Своё выражение</Option>
      </Select>
    </Setting>
    {(plan === 'weekdays' || plan === 'daily') && <Setting label="Время">
      <Field type="time" value={exact.time} readOnly={!update} required
        onChange={event => { if (event.target.value) update?.({ ...trigger, cron: planCron(plan, event.target.value) }, '@start.time') }} onBlur={seal} />
    </Setting>}
    {plan === 'custom' && <Setting label="Выражение cron" hint="Пять полей: минута, час, день месяца, месяц, день недели.">
      <Field value={trigger.cron} maxLength={100} readOnly={!update} spellCheck={false}
        onChange={event => update?.({ ...trigger, cron: event.target.value }, '@start.cron')} onBlur={seal} />
    </Setting>}
    <Setting label="Часовой пояс">
      <SearchSelect className="flow-field" value={trigger.timeZone} disabled={!update} options={zones} search="Город или регион" onChange={timeZone => update?.({ ...trigger, timeZone })} />
    </Setting>
    <Switch label="Выполнить пропущенное после сна" disabled={!update} checked={trigger.catchUp} onChange={catchUp => update?.({ ...trigger, catchUp })} />
    <div className="step-result" role="status">{!dates ? <p>Считаем ближайшие запуски…</p> : dates.length ? <><h3>Ближайшие запуски</h3>
      <ul>{dates.slice(0, 3).map(date => <li key={date}>{showTime(date, trigger.timeZone)}</li>)}</ul></> :
      <p data-state="failed">Таких дат нет. Проверьте поля расписания.</p>}</div>
  </>
}

/** The start of the process: the first tile of the canvas. */
export function StartPanel({ trigger, live, update, seal, issue, run, close }: {
  trigger: WorkflowTrigger; live: boolean; update?: Update; seal?: () => void; issue?: string
  run?: RunDetail | null; close: () => void
}) {
  const info = triggerCatalog[trigger.kind], Icon = triggerIcons[trigger.kind]
  return <SidePanel title="Запуск" icon={<span className="workflow-tile-icon"><Icon size={20} /></span>} close={close}>
    <div className="step-panel">
      <p>{info.does}</p>
      {!issue && removedTrigger(trigger, live) && <p role="alert">{info.retired}</p>}
      <section className="step-settings" aria-label="Настройки запуска">
        <Setting label="Как запускать" issue={issue}>
          <Select className="flow-field" value={trigger.kind} disabled={!update} onChange={kind => {
            if (kind === 'schedule') update?.(morning)
            else if (kind === 'manual' || kind === 'chat') update?.({ kind })
          }}>
            {(['manual', 'schedule', 'chat'] as const).map(kind => <Option key={kind} value={kind}>{triggerCatalog[kind].title}</Option>)}
            {(trigger.kind === 'event' || trigger.kind === 'message') && <Option value={trigger.kind} disabled>{info.title}</Option>}
          </Select>
        </Setting>
        {trigger.kind === 'schedule' && <ScheduleFields {...{ trigger, update, seal }} />}
      </section>
      {run && <p>Последний прогон: <a href={workflowLink(run.workflowId, run.id)}>{runTitle(run)}</a></p>}
    </div>
  </SidePanel>
}
