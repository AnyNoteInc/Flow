import { useEffect, useState } from 'react'
import { Button, Card, Chip, Option, Select } from '@flow/design-system'
import { dailyMailId, isExchangeMail, sameRevision, type ComputerUseStatus, type ScheduleView, type VersionedWorkflow, type WorkflowSummary } from '@flow/shared'
import { CalendarDays, Clock } from './icons'
import { defaultSchedule, showTime, TriggerForm } from './schedule-form'
import { workflowLink } from './routes'
import { schedulePresets, triggerText } from './trigger-text'
import { blockTexts } from './workflow-status'
import './schedule.css'

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
const labels = { today: ['00', '03', '06', '09', '12', '15', '18', '21', '24'], week: ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'] }
const name = { queued: 'В очереди', running: 'Идёт', completed: 'Готово', failed: 'Ошибка', interrupted: 'Прерван', waiting: 'Ожидание', cancelled: 'Отменён' }
function instant(date: Date, now: Date, week: boolean) {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (week ? (now.getDay() + 6) % 7 : 0))
  const end = new Date(start)
  end.setDate(start.getDate() + (week ? 7 : 1))
  if (date < start || date >= end) return -1
  const minutes = date.getHours() * 60 + date.getMinutes()
  return ((week ? (date.getDay() + 6) % 7 : 0) + minutes / 1440) * (week ? 100 : 700)
}
function Timeline({ plan, now, week }: { plan: ScheduleView; now: Date; week: boolean }) {
  const markers = [...plan.recent, ...plan.next.map(time => ({ time, status: 'next' }))]
  const current = instant(now, now, week)
  return <svg aria-hidden viewBox="0 0 700 34" preserveAspectRatio="none">
    {markers.map(({ time, status }) => {
      const x = instant(new Date(time), now, week)
      return x < 0 ? null : <rect key={time + status} x={Math.min(x, 686)} y="6" rx="5" width="14" height="22" data-status={status} />
    })}
    <line x1={current} x2={current} y1="0" y2="34" />
  </svg>
}

export function Schedule({ live }: { live: boolean }) {
  const [week, setWeek] = useState(false)
  const [plans, setPlans] = useState<ScheduleView[]>([])
  const [mailSource, setMailSource] = useState<'okno' | 'apple'>()
  const [computer, setComputer] = useState<ComputerUseStatus>()
  const [items, setItems] = useState<WorkflowSummary[]>([])
  const [selected, choose] = useState('')
  const [target, pick] = useState('')
  const [editing, setEditing] = useState<VersionedWorkflow>()
  const [now, clock] = useState(() => new Date())
  const [busy, wait] = useState(false)
  const [failed, fail] = useState(false)
  const [error, alert] = useState('')
  const [refresh, load] = useState(0)
  const api = window.flow
  const current = plans.find(p => p.workflowId === selected) ?? plans[0]
  const mail = current?.workflowId === dailyMailId
  const apple = mail && mailSource === 'apple'
  const waiting = mail && current.enabled && current.available && current.nextAt !== null && current.nextAt <= now.getTime()
  const unavailable = apple && computer && (computer.reason !== 'ready' || computer.simulated)
  const id = items.find(w => w.id === target)?.id ?? items[0]?.id ?? ''
  useEffect(() => {
    if (!apple || !api) return
    let initial = true
    const stop = api.on('computerUse.changed', state => { initial = false; setComputer(state) })
    api.computerUse.status().then(state => { if (initial) setComputer(state) },
      () => { if (initial) setComputer(undefined) })
    return () => { initial = false; stop() }
  }, [api, apple])
  useEffect(() => {
    if (!api) return
    let serial = 0
    const update = () => {
      const ticket = ++serial
      Promise.all([api.schedules.list(), api.workflows.list()]).then(async ([schedules, summaries]) => {
        // An unpublished draft may target a different mailbox connector.
        const plan = schedules.find(row => row.workflowId === dailyMailId)
        const version = plan && await api.workflows.version({ id: dailyMailId, revision: plan.version.revision }).catch(() => undefined)
        if (ticket !== serial) return
        setMailSource(version && sameRevision(plan?.version, version) ? isExchangeMail(version.graph) ? 'okno' : 'apple' : undefined)
        setPlans(schedules)
        setItems(summaries.filter(item => item.id !== 'sentry-fix' && item.id !== dailyMailId && item.state !== 'invalid'))
        fail(false)
        clock(new Date())
      }, () => { if (ticket === serial) fail(true) })
    }
    const stop = [api.on('schedules.changed', update), api.on('workflows.changed', update),
      api.on('runs.changed', item => { if (item.event.source === 'schedule') update() })]
    const timer = setInterval(update, 60_000)
    update()
    return () => { serial++; clearInterval(timer); stop.forEach(fn => fn()) }
  }, [api, refresh])
  async function change(what: 'draft' | 'pause' | 'start', workflow = id) {
    if (busy || !api) return
    wait(true)
    alert('')
    try {
      if (what === 'draft') {
        const { draft } = await api.workflows.get(workflow)
        if (!draft) throw new Error('Unavailable')
        setEditing(draft)
      } else if (current) {
        const { workflowId, activation, control, enabled, version } = current
        if (what === 'pause') await api.schedules.control({ workflowId, activation, control, enabled: !enabled })
        else {
          const { runId } = await api.runs.start({ workflowId, version })
          window.location.hash = workflowLink(workflowId, runId)
        }
      }
    } catch { alert('Действие недоступно. Проверьте состояние процесса и версию расписания.') }
    finally { wait(false) }
  }
  return <section className="schedule-page">
    <header><p><Clock size={18} />Время на шкале · {zone}</p>
      <div><Button aria-pressed={!week} variant={!week ? 'tonal' : 'text'} onClick={() => setWeek(false)}>Сегодня</Button>
        <Button aria-pressed={week} variant={week ? 'tonal' : 'text'} onClick={() => setWeek(true)}>Неделя</Button></div>
    </header>
    {failed && <p role="alert">Не удалось открыть расписание. <Button onClick={() => load(n => n + 1)}>Повторить</Button></p>}
    {error && <p role="alert">{error}</p>}
    <Card className="schedule-create">
      <header><CalendarDays size={24} /><h2>Способ запуска</h2>
        {items.length === 0 ? <a href="#/processes">Создать процесс</a> : !editing && <>
          <Select className="flow-field" aria-label="Процесс для расписания" value={id} onChange={next => pick(next)}>
            {items.map(w => <Option key={w.id} value={w.id}>{w.name} · {w.id}</Option>)}
          </Select>
          <Button variant="primary" disabled={busy} onClick={() => void change('draft')}>Настроить расписание</Button>
        </>}
      </header>
      {editing && <><h3>{editing.graph.name} · Версия {editing.revision}</h3>
        <TriggerForm live={live} draft={editing} initial={editing.graph.trigger.kind === 'schedule' ? editing.graph.trigger : defaultSchedule}
          saved={saved => { window.location.hash = workflowLink(saved.graph.id) }} cancel={() => setEditing(undefined)} /></>}
    </Card>
    {current ? <div className="schedule-view">
      <Card className="timeline">
        <div className="timeline-axis"><span>Процесс</span><div>{labels[week ? 'week' : 'today'].map(v => <span key={v}>{v}</span>)}</div></div>
        {plans.map(plan => <button key={plan.workflowId} type="button" aria-pressed={plan.workflowId === current.workflowId}
          onClick={() => choose(plan.workflowId)}><span><strong>{plan.name}</strong>
            <small>{!plan.enabled ? 'На паузе' : !plan.available ? plan.blocked === 'rights' ? 'Нужно подтвердить' : 'Недоступно' : schedulePresets.get(plan.trigger.cron) ?? plan.trigger.cron}</small></span>
          <Timeline plan={plan} now={now} week={week} />
        </button>)}
        <footer><span>Выполнено</span><span>Ошибка</span><span>Запланировано</span>
          <span>Сейчас {now.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}</span></footer>
      </Card>
      <Card className="plan-selection">
        <Chip>{!current.enabled ? 'На паузе' : !current.available ? 'Запуск недоступен' :
          unavailable ? 'Ожидание Computer Use' : waiting ? 'Ожидание запуска' : 'Активно'}</Chip>
        <h2>{current.name}</h2>
        <a href={workflowLink(current.workflowId)}>Открыть схему · Версия {current.version.revision}</a>
        <p>{triggerText(current.trigger)}</p>
        {current.blocked && !unavailable && <p role="status">{blockTexts[current.blocked]}</p>}
        {unavailable && <p role="status">Для сбора нужен Computer Use на этом Mac. <a href="#/extensions/connections">Проверить</a></p>}
        {waiting && current.nextAt !== null && <p>Сбор за {showTime(new Date(current.nextAt).toISOString(), current.trigger.timeZone)} ещё не начался.
          После восстановления доступа «Поток» выполнит его один раз.</p>}
        {mail && !mailSource && <p role="status">Не удалось проверить источник почты для этой версии.</p>}
        {mail && mailSource === 'okno' && <p>Exchange через okno · «Входящие». При каждом запуске Codex получит темы и фрагменты
          до 50 уже прочитанных писем за неделю, по которым ещё не было сводки. Apple Mail можно закрыть.</p>}
        {apple && <p>В Apple Mail выберите «Входящие» в разделе Exchange. Общая папка в «Избранном» не подходит.
          При запуске вручную и по расписанию Codex получит заголовки и фрагменты прочитанных писем из видимого списка.</p>}
        {current.next.length > 0 && <section><h3>Ближайшие запуски</h3>
          {current.next.slice(0, 3).map(date => <p key={date}>{showTime(date, current.trigger.timeZone)}</p>)}</section>}
        {!!current.recent.length && <section><h3>Последние прогоны</h3>
          {current.recent.slice(0, 4).map(run => <a key={run.id} href={workflowLink(current.workflowId, run.id)}>
            {showTime(run.time, current.trigger.timeZone)} · {name[run.status]}</a>)}</section>}
        <footer>
          <Button variant="tonal" disabled={busy || !current.available} onClick={() => void change('start')}>Запустить сейчас</Button>
          <Button disabled={busy || !current.enabled && !current.available} onClick={() => void change('pause')}>
            {current.enabled ? 'Пауза' : 'Возобновить'}</Button>
          {current.workflowId !== dailyMailId &&
            <Button variant="text" disabled={busy} onClick={() => void change('draft', current.workflowId)}>Изменить время</Button>}
        </footer>
      </Card>
    </div> : !failed && <Card className="schedule-empty"><CalendarDays size={36} />
      <h2>Расписаний пока нет</h2><p>Выберите процесс, задайте время и согласуйте новую версию. Здесь появятся ближайшие запуски и история.</p></Card>}
  </section>
}
