import { useEffect, useState } from 'react'
import { Button, Notice, Option, Row, Rows, Select, Switch } from '@flow/design-system'
import type { MemoryPreferences, ProcessMemorySettings } from '@flow/shared'
import { FolderOpen, Trash2 } from './icons'
import { useOwnerGeneration } from './owner'
import { ProcessCodexMemory } from './process-codex-memory'
import type { SettingProps } from './profile-settings'

const days = ['Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота', 'Воскресенье']
const hours = Array.from({ length: 24 }, (_, i) => i)
const budgets = [[0, 'Не передавать'], [2000, 'Немного'], [4000, 'Обычно'], [8000, 'Больше'], [16_000, 'Как можно больше']] as const

function Notes({ generation }: { generation: number }) {
  const [saved, show] = useState<MemoryPreferences>()
  const [state, report] = useState<'ready' | 'busy' | 'failed' | 'closed'>('busy')
  const [attempt, retry] = useState(0)
  useEffect(() => {
    let active = true
    void window.flow!.memory.settings({ generation }).then(next => { if (active) { show(next); report('ready') } },
      () => { if (active) report('closed') })
    return () => { active = false }
  }, [generation, attempt])
  if (state === 'closed') return <Notice kind="warning" action={<a href="#/memory">Открыть «Память»</a>}>Настройки заметок сейчас закрыты.</Notice>
  if (!saved) return <p role="status">Загружаем настройки заметок…</p>
  const { value, revision } = saved, busy = state === 'busy'
  async function change(patch: Partial<ProcessMemorySettings>) {
    if (busy) return
    report('busy')
    try {
      show(await window.flow!.memory.configure({ generation, revision, value: { ...value, ...patch } }))
      report('ready')
    } catch { report('failed') }
  }
  const known: readonly (readonly [number, string])[] = budgets.some(([size]) => size === value.budget) ? budgets : [...budgets, [value.budget, 'Свой объём']]
  return <Rows title="Заметки «Потока»">
    <Row label="Сколько заметок получает процесс" hint="Сначала закреплённые и подходящие к задаче. Остальные агент находит поиском.">
      <Select aria-label="Сколько заметок получает процесс" disabled={busy} value={value.budget} onChange={next => void change({ budget: Number(next) })}>
        {known.map(([size, name]) => <Option key={size} value={size}>{name}{!!size && ' · до ' + size.toLocaleString('ru-RU') + ' знаков'}</Option>)}
      </Select>
    </Row>
    <Switch label="Уборка раз в неделю" hint="Находит повторы, противоречия и устаревшее. Решаете вы, во «Входящих»." disabled={busy}
      checked={value.cleanup} onChange={cleanup => void change({ cleanup })} />
    {value.cleanup && <Row label="Когда убирать">
      <Select disabled={busy} aria-label="День уборки" value={value.weekday} onChange={next => void change({ weekday: Number(next) })}>
        {days.map((day, i) => <Option value={i + 1} key={day}>{day}</Option>)}
      </Select>
      <Select disabled={busy} aria-label="Время уборки" value={value.hour} onChange={next => void change({ hour: Number(next) })}>
        {hours.map(hour => <Option key={hour} value={hour}>{String(hour).padStart(2, '0')}:00</Option>)}
      </Select>
    </Row>}
    {state === 'failed' && <Notice kind="error" action={<Button variant="text" onClick={() => retry(attempt + 1)}>Загрузить заново</Button>}>
      Не удалось сохранить: настройки изменились в другом месте.</Notice>}
  </Rows>
}

/** `act` runs an action of Codex memory and reports its failure below the form. */
export function MemorySettings({ value, busy, change, account, api, act }: SettingProps & {
  act: (action: () => Promise<unknown>) => void
}) {
  const generation = useOwnerGeneration()
  const available = account?.memoryAccess === 'ready'
  const remember = available && value.memoryEnabled === true
  const reserve = value.memoryMinRemaining ?? 30
  return <>
    {account?.mode === 'replay' && <p className="memory-example">Договорённость в записи действует до перезапуска. Для проверки открывается отдельная тестовая папка.
      В личном чате выберите «Показывай суммы в рублях». Затем начните новую сессию и спросите о валюте.
      В примере осталось 65 % лимита. <a href="#/overview">Перейти в чат</a></p>}
    <Rows title="Память Codex в чате">
      {!available && account?.mode !== 'smoke' && <Notice kind="warning">{account?.memoryAccess === 'differentAccount'
        ? 'Эта память принадлежит другому аккаунту. Войдите через исходный аккаунт ChatGPT.'
        : account?.memoryAccess === 'managed' ? 'Память Codex работает только с личным планом ChatGPT. Заметки «Потока» доступны и с этим аккаунтом.'
        : 'Для памяти нужен вход через ChatGPT.'}</Notice>}
      <Switch label="Запоминать разговоры" hint="И вспоминать их в новых. Разговоры, где были данные извне, Codex не запоминает."
        disabled={busy || !available} checked={remember} onChange={memoryEnabled => void change('memory', { memoryEnabled })} />
      <Row label="Запас лимита" hint="Если лимита ChatGPT осталось меньше, Codex отложит запоминание.">
        <Select aria-label="Запас лимита" disabled={busy || !remember} value={reserve}
          onChange={next => void change('memory', { memoryMinRemaining: Number(next) })}>
          {[...new Set([10, 20, 30, 40, 50, 75, reserve])].sort((a, b) => a - b).map(percent =>
            <Option value={percent} key={percent}>{percent} %</Option>)}
        </Select>
      </Row>
      {available && <Row label="Сохранённое" hint={<>Прочитать можно в разделе <a href="#/memory?kind=codex">Память</a>.</>}>
        <div className="memory-actions">
          <Button disabled={busy} onClick={() => act(async () => api.memory.openFolder({ generation: (await api.chat.state('main')).generation, place: 'chat' }))}>
            <FolderOpen size={17} aria-hidden />Открыть папку</Button>
          <Button disabled={busy} onClick={() => act(() => api.memory.codex.reset())}><Trash2 size={17} aria-hidden />Сбросить память Codex</Button>
        </div>
      </Row>}
    </Rows>
    <ProcessCodexMemory />
    {generation !== undefined && <Notes key={generation} generation={generation} />}
  </>
}
