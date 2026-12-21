import { useEffect, useState } from 'react'
import { Button, Field, Option, Select } from '@flow/design-system'
import type { MemoryPreferences, ProcessMemorySettings } from '@flow/shared'
import { useOwnerGeneration } from './owner'

const days = ['Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота', 'Воскресенье']
const scopes = [['workflow', 'Процессы'], ['agent', 'Роли агентов'], ['repo', 'Репозитории']] as const
const hours = Array.from({ length: 24 }, (_, i) => i)

function Rules({ generation }: { generation: number }) {
  const [saved, show] = useState<MemoryPreferences>()
  const [draft, change] = useState<ProcessMemorySettings>()
  const [budget, limit] = useState('')
  const [status, report] = useState<'loading' | 'ready' | 'busy' | 'saved' | 'failed'>('loading')
  const [revision, refresh] = useState(0)
  useEffect(() => {
    let active = true
    report('loading')
    if (!window.flow) { report('failed'); return }
    void window.flow.memory.settings({ generation }).then(next => {
      if (!active) return
      show(next)
      change(next.value)
      limit(String(next.value.budget))
      report('ready')
    }, () => { if (active) report('failed') })
    return () => { active = false }
  }, [generation, revision])
  const retry = <Button variant="text" onClick={() => refresh(revision + 1)}>Загрузить заново</Button>
  if (status === 'loading') return <p role="status">Загружаем правила памяти…</p>
  if (!draft || !saved) return <p role="alert">Проверьте, доступна ли память этого профиля. {retry}</p>
  const valid = /^\d{1,5}$/.test(budget) && Number(budget) <= 16384
  const busy = status === 'busy'
  const value = { ...draft, budget: Number(budget) }
  const dirty = JSON.stringify(value) !== JSON.stringify(saved.value)
  const update = (fields: Partial<ProcessMemorySettings>) => { change({ ...draft, ...fields }); report('ready') }
  async function save() {
    if (!window.flow || !saved || busy || !dirty || !valid) return
    report('busy')
    try {
      const next = await window.flow.memory.configure({ generation, revision: saved.revision, value })
      show(next)
      change(next.value)
      limit(String(next.value.budget))
      report('saved')
    } catch { report('failed') }
  }
  return <fieldset className="memory-rules" disabled={busy}>
    <legend>Память процессов</legend>
    <label className="preference-row">
      <span>Объём контекста<small>От 0 до 16 384 знаков вместе со ссылками на источники. При нуле тред запускается без пакета памяти.</small></span>
      <Field type="number" min={0} max={16384} step={1} aria-label="Объём контекста" aria-invalid={!valid}
        value={budget} onChange={e => { limit(e.target.value); report('ready') }} />
    </label>
    <div><h3>Автоматически принимать проверенные факты</h3>
      <p>Только новые результаты внутренних проверок. Для писем, веб-страниц, внешних инструментов, предпочтений и сведений о людях всегда требуется ваше решение.</p>
    </div>
    {scopes.map(([kind, label]) => <label key={kind} className="preference-row">
      <span>{label}</span>
      <input className="flow-switch" type="checkbox" role="switch" aria-label={'Автопринятие · ' + label}
        checked={draft.automatic.includes(kind)} onChange={e => update({ automatic:
          e.target.checked ? [...draft.automatic, kind] : draft.automatic.filter(item => item !== kind) })} />
    </label>)}
    <label className="preference-row">
      <span>Еженедельная уборка<small>Показывать предложения во «Входящих». Каждую правку нужно подтвердить отдельно.</small></span>
      <input className="flow-switch" type="checkbox" role="switch" aria-label="Еженедельная уборка" checked={draft.cleanup}
        onChange={e => update({ cleanup: e.target.checked })} />
    </label>
    <div className="preference-row">
      <span>По местному времени</span>
      <Select disabled={!draft.cleanup} aria-label="День уборки" value={draft.weekday} onChange={next => update({ weekday: Number(next) })}>
        {days.map((day, i) => <Option value={i + 1} key={day}>{day}</Option>)}
      </Select>
      <Select disabled={!draft.cleanup} aria-label="Время уборки" value={draft.hour} onChange={next => update({ hour: Number(next) })}>
        {hours.map(hour => <Option key={hour} value={hour}>{String(hour).padStart(2, '0')}:00</Option>)}
      </Select>
    </div>
    <div className="memory-rule-actions">
      <Button disabled={!dirty || !valid} onClick={() => void save()}>Сохранить правила</Button>
      {!valid && <span role="alert">Укажите целое число от 0 до 16 384.</span>}
      {status === 'saved' && <span role="status">Правила памяти сохранены</span>}
      {status === 'failed' && <span role="alert">Не удалось сохранить. Проверьте последнюю версию. {retry}</span>}
    </div>
  </fieldset>
}

export function MemorySettings() {
  const generation = useOwnerGeneration()
  return generation === undefined ? <p>Правила памяти процессов доступны после входа в учебный профиль.</p> :
    <Rules key={generation} generation={generation} />
}
