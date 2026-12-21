import { useEffect, useState } from 'react'
import { Button, Field } from '@flow/design-system'
import { scheduleTrigger, type MessageArea, type ScheduleTrigger, type VersionedWorkflow, type WorkflowTrigger } from '@flow/shared'
import { channelNames } from './comm-data'
import { schedulePresets } from './trigger-text'

const local = Intl.DateTimeFormat().resolvedOptions().timeZone
const zones = Array.from(new Set(['UTC', local, 'Europe/Moscow', 'Asia/Yekaterinburg', 'America/New_York',
  ...Intl.supportedValuesOf('timeZone')]))
export const defaultSchedule: ScheduleTrigger = { kind: 'schedule', cron: '0 9 * * 1-5', timeZone: local, catchUp: true }
export function showTime(date: string, timeZone: string) {
  return new Date(date).toLocaleString('ru-RU', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone })
}
export function TriggerForm({ draft, initial, saved, cancel }: {
  draft: VersionedWorkflow; initial: WorkflowTrigger; saved: (result: VersionedWorkflow) => void; cancel: () => void
}) {
  const conversationOnly = draft.graph.nodes.some(node => node.type === 'communicate')
  const [areas, setAreas] = useState<MessageArea[]>([])
  useEffect(() => {
    let current = true
    void window.flow?.comms.areas().then(items=>{ if (current) setAreas(items) },()=>{})
    return ()=>{ current=false }
  },[])
  const [trigger, edit] = useState<WorkflowTrigger>(conversationOnly ? draft.graph.trigger : initial)
  const areaIndex = trigger.kind === 'message' ? areas.findIndex(({ trigger: area }) =>
    area.source === trigger.source && area.connection === trigger.connection && area.scope === trigger.scope) : -1
  const [calculated, setPreview] = useState<{ source: ScheduleTrigger; dates: string[] }>()
  const preview = calculated?.source === trigger ? calculated.dates : undefined
  const [busy, wait] = useState(false)
  const [error, fail] = useState(false)
  useEffect(() => {
    if (!window.flow || trigger.kind !== 'schedule') return
    let current = true
    const timer = setTimeout(() => {
      if (!scheduleTrigger.safeParse(trigger).success) { setPreview({ source: trigger, dates: [] }); return }
      window.flow!.schedules.preview(trigger).then(value => {
        if (current) setPreview({ source: trigger, dates: value })
      }, () => { if (current) setPreview({ source: trigger, dates: [] }) })
    }, 160)
    return () => { current = false; clearTimeout(timer) }
  }, [trigger])
  const disabled = busy || (trigger.kind === 'schedule' && !preview?.length) || (trigger.kind === 'message' && areaIndex < 0)
  async function save() {
    if (!window.flow || disabled) return
    wait(true)
    fail(false)
    try {
      const { revision, digest, graph } = draft
      saved(await window.flow.schedules.save({ id: graph.id, version: { revision, digest }, trigger }))
    } catch { fail(true) }
    finally { wait(false) }
  }
  return <form className="trigger-form" onSubmit={e => { e.preventDefault(); void save() }}>
    <label>Способ запуска<select className="flow-field" disabled={busy || conversationOnly} value={trigger.kind} onChange={e => {
      fail(false)
      switch (e.target.value) {
        case 'message': if (areas[0]) edit(areas[0].trigger); break
        case 'schedule': edit(defaultSchedule); break
        case 'manual': edit({ kind: 'manual' }); break
        case 'chat': edit({ kind: 'chat' }); break
        case 'event': edit({ kind: 'event', source: 'sentry', event: 'issue.created' })
      }
    }}>
      {!conversationOnly && <>
        <option value="manual">Вручную</option><option value="schedule">По расписанию</option>
        <option value="event">По событию</option><option value="chat">Из чата</option>
      </>}
      {(areas.length > 0 || trigger.kind === 'message') && <option value="message">Новое сообщение</option>}
    </select></label>
    {trigger.kind === 'message' && <>
      <label>Канал, подключение и область<select className="flow-field" disabled={busy || !areas.length}
        value={areaIndex} onChange={e => {
          const area = areas[Number(e.target.value)]
          if (area) { fail(false); edit(area.trigger) }
        }}>
        {areaIndex < 0 && <option value={-1} disabled>Выберите доступный канал</option>}
        {areas.map((area, i) => <option key={i} value={i}>{channelNames[area.trigger.source]} · {area.trigger.connection} · {area.title ?? area.trigger.scope}</option>)}
      </select></label>
      {draft.graph.nodes.some(node => node.type === 'awaitReply') &&
        <p>Вопрос и напоминание всегда относятся к одной беседе. Запуск по расписанию недоступен.</p>}
      <p>Процесс получит только новое сообщение из выбранной области после публикации. Отправку нужно одобрить отдельно.</p>
    </>}
    {trigger.kind === 'event' && <>
      <label>Источник<select className="flow-field" disabled={busy} value={trigger.source} onChange={e =>
        edit({ ...trigger, source: e.target.value as typeof trigger.source })}>
        <option value="sentry">Sentry</option><option value="jira">Jira</option><option value="gitlab">GitLab</option>
      </select></label>
      <label>Событие<Field value={trigger.event} onChange={e => edit({ ...trigger, event: e.target.value })}
        disabled={busy} required maxLength={80} /></label>
      <p>После публикации настройте правило для проекта {draft.graph.project} в разделе «Процессы».</p>
    </>}
    {trigger.kind === 'chat' && <p>После публикации процесс можно выбрать в чате. Одно сообщение запустит один прогон.</p>}
    {trigger.kind === 'schedule' && <>
      <label>Когда запускать<select className="flow-field" value={schedulePresets.has(trigger.cron) ? trigger.cron : ''}
        disabled={busy} onChange={e => edit({ ...trigger, cron: e.target.value })}>
        {Array.from(schedulePresets, ([cron, label]) => <option key={cron} value={cron}>{label}</option>)}
        <option value="">Своё время</option>
      </select></label>
      <label>Выражение cron<Field value={trigger.cron} required disabled={busy} maxLength={100} spellCheck={false}
        onChange={e => edit({ ...trigger, cron: e.target.value })} /></label>
      <label>Часовой пояс<select className="flow-field" value={trigger.timeZone} disabled={busy}
        onChange={e => edit({ ...trigger, timeZone: e.target.value })}>
        {zones.map(zone => <option key={zone} value={zone}>{zone.replaceAll('_', ' ')}</option>)}
      </select></label>
      <label className="trigger-catch"><input type="checkbox" className="flow-switch" role="switch" disabled={busy}
        checked={trigger.catchUp} onChange={e => edit({ ...trigger, catchUp: e.target.checked })} />Один раз выполнить пропущенное после сна</label>
      <div className="trigger-next" role="status">{!preview ? 'Считаем время…' : preview.length ?
        <><strong>Ближайшие запуски</strong>{preview.slice(0, 3).map(date => <span key={date}>{showTime(date, trigger.timeZone)}</span>)}</> :
        'Нет подходящих дат. Проверьте пять полей cron и часовой пояс.'}</div>
    </>}
    <p>Изменение сохранится в черновике. Проверьте его и согласуйте публикацию во «Входящих».</p>
    {error && <p role="alert">Не удалось изменить привязку. Проверьте поля и актуальность версии.</p>}
    <footer>
      <Button variant="text" disabled={busy} onClick={cancel}>Отмена</Button>
      <Button type="submit" variant="primary" disabled={disabled}>Сохранить привязку</Button>
    </footer>
  </form>
}
