import { useEffect, useState } from 'react'
import { Check, Database, Laptop, Moon, Palette, Search, Sun } from 'lucide-react'
import { Button, Card, Field } from '@flow/design-system'
import type { FlowApi, RequestArgs, SettingsValues } from '@flow/shared'
import './settings.css'

type Group = 'general' | 'data'
type Preferences = Record<Group, SettingsValues>
type Update = RequestArgs<'settings.set'>

// A broadcast can race with an outstanding read. Replay only the patches for that group.
export function observeSettings(api: Pick<FlowApi, 'settings' | 'on'>,
  publish: (values: Preferences) => void, fail: () => void) {
  let active = true
  let ready = false
  const state: Preferences = { general: {}, data: {} }
  const stop = api.on('settings.changed', ({ group, patch }) => {
    if (group !== 'general' && group !== 'data') return
    state[group] = { ...state[group], ...patch }
    if (ready) publish({ ...state })
  })
  Promise.all([api.settings.get('general'), api.settings.get('data')]).then(([general, data]) => {
    if (!active) return
    state.general = { ...general, ...state.general }
    state.data = { ...data, ...state.data }
    ready = true
    publish({ ...state })
  }, () => { if (active) fail() })
  return () => {
    active = false
    stop()
  }
}

export function usePreferences() {
  const [values, setValues] = useState<Preferences>()
  const [error, setError] = useState(false)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (window.flow) return observeSettings(window.flow, setValues, () => setError(true))
  }, [attempt])
  useEffect(() => {
    const system = window.matchMedia('(prefers-color-scheme: dark)')
    const theme = values?.general.theme
    function apply() {
      document.documentElement.dataset.theme = theme === 'system' ? (system.matches ? 'dark' : 'light') : theme ?? 'light'
    }
    apply()
    system.addEventListener('change', apply)
    return () => system.removeEventListener('change', apply)
  }, [values?.general.theme])
  return { values, error, retry: () => { setError(false); setAttempt(previous => previous + 1) } }
}

const sections = [
  { id: 'general', title: 'Общие', icon: Palette, terms: 'тема оформление светлая тёмная системная' },
  { id: 'data', title: 'Данные и журналы', icon: Database, terms: 'уровень подробность срок хранение архив' },
] as const
const themes = [
  { id: 'light', icon: Sun, label: 'Светлая' },
  { id: 'dark', icon: Moon, label: 'Тёмная' },
  { id: 'system', icon: Laptop, label: 'Системная' },
] as const

export function Settings({ values, error, retry }: ReturnType<typeof usePreferences>) {
  const [selected, select] = useState<Group>('general')
  const [filter, setFilter] = useState('')
  const [status, setStatus] = useState<'idle' | 'pending' | 'saved' | 'failed'>('idle')
  const groups = sections.filter(item =>
    (item.title + ' ' + item.terms).toLowerCase().replaceAll('ё', 'е')
      .includes(filter.trim().toLowerCase().replaceAll('ё', 'е')))
  const section = groups.find(item => item.id === selected) ?? groups[0]
  const api = window.flow
  if (!api) return <Card>Настройки доступны в настольном приложении «Поток».</Card>
  if (error) return <Card><p role="alert">Не удалось прочитать настройки.</p><Button onClick={retry}>Повторить</Button></Card>
  if (!values) return <p role="status">Загружаем настройки…</p>
  const busy = status === 'pending'
  async function change(...args: Update) {
    if (!api || busy) return
    setStatus('pending')
    try {
      await api.settings.set(...args)
      setStatus('saved')
    } catch {
      setStatus('failed')
    }
  }
  const retention = values.data.logRetentionDays ?? 30
  return (
    <div className="preferences">
      <div className="preferences-groups">
        <label className="preferences-search">
          <Search size={17} aria-hidden />
          <Field type="search" aria-label="Поиск по настройкам" placeholder="Найти настройку" value={filter}
            onChange={event => setFilter(event.target.value)} />
        </label>
        <nav aria-label="Группы настроек">
          {groups.map(item => (
            <button key={item.id} aria-current={section?.id === item.id ? 'true' : undefined}
              onClick={() => { select(item.id); setStatus('idle') }}>
              <item.icon size={18} aria-hidden />{item.title}
            </button>
          ))}
        </nav>
      </div>
      {section ? (
        <Card className="preferences-form">
          <header><h2>{section.title}</h2><code>flow.db / settings</code></header>
          {section.id === 'general' && (
            <fieldset disabled={busy} className="theme-picker">
              <legend>Тема оформления</legend>
              <p>Системная тема меняется вместе с оформлением устройства.</p>
              <div>{themes.map(({ id, icon: Icon, label }) => (
                <button type="button" key={id} aria-pressed={values.general.theme === id}
                  onClick={() => void change('general', { theme: id })}>
                  <Icon size={19} aria-hidden />{label}
                </button>
              ))}</div>
            </fieldset>
          )}
          {section.id === 'data' && (
            <>
              <label className="preference-row">
                <span>Подробность журнала<small>Какие события записывать в файл сеанса.</small></span>
                <select aria-label="Подробность журнала" disabled={busy} value={values.data.logLevel}
                  onChange={event => void change('data', { logLevel: event.target.value === 'debug' ? 'debug' : 'info' })}>
                  <option value="info">Основные события</option>
                  <option value="debug">Для отладки</option>
                </select>
              </label>
              <label className="preference-row">
                <span>Срок до архивации<small>Сколько хранить журналы без сжатия.</small></span>
                <select aria-label="Срок до архивации" disabled={busy} value={retention}
                  onChange={event => void change('data', { logRetentionDays: Number(event.target.value) })}>
                  {[...new Set([7, 14, 30, 60, 90, retention])].sort((a, b) => a - b).map(days =>
                    <option value={days} key={days}>{days} дн.</option>)}
                </select>
              </label>
            </>
          )}
          <footer role="status" data-state={status}>
            {status === 'idle' && 'Изменения сохраняются автоматически'}
            {status === 'pending' && 'Сохраняем…'}
            {status === 'saved' && <><Check size={16} aria-hidden />Сохранено на этом устройстве</>}
            {status === 'failed' && 'Не удалось сохранить изменения. Попробуйте ещё раз.'}
          </footer>
        </Card>
      ) : <p role="status">Настроек с таким названием нет.</p>}
    </div>
  )
}
