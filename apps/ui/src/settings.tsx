import { useEffect, useRef, useState } from 'react'
import { Check, FolderOpen, Laptop, Moon, Search, Sun, Trash2 } from './icons'
import { Button, Card, Field } from '@flow/design-system'
import { AccessPanel, accessGroups } from './access-settings'
import { ObservationSettings, DataSettings } from './data-settings'
import { GeneralSettings, RoleSettings } from './profile-settings'
import { GroupActions, FileSources, GroupLinks } from './setting-details'
import { groupsFor, directories } from './setting-groups'
import { settingsGroup, type SettingsGroup, type SystemSettings, type AuthStatus, type FlowApi, type RequestArgs, type SettingsValues } from '@flow/shared'
import { UpdateSettings } from './updates'
import './settings.css'

type Group = SettingsGroup
type Preferences = Record<Group, SettingsValues>
type Update = RequestArgs<'settings.set'>

// A broadcast can race with an outstanding read. Replay only the patches for that group.
export function observeSettings(api: Pick<FlowApi, 'settings' | 'on'>,
  publish: (values: Preferences) => void, fail: () => void) {
  let active = true
  let ready = false
  const state = Object.fromEntries(settingsGroup.options.map(group => [group, {}])) as Preferences
  const stop = api.on('settings.changed', ({ group, patch }) => {
    state[group] = { ...state[group], ...patch }
    if (ready) publish({ ...state })
  })
  Promise.all(settingsGroup.options.map(async group => [group, await api.settings.get(group)] as const))
    .then(data => {
      if (!active) return
      for (const [group, values] of data) state[group] = { ...values, ...state[group] }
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
    if (window.flow) return observeSettings(window.flow, next => { setValues(next); setError(false) }, () => setError(true))
  }, [attempt])
  useEffect(() => {
    const systemLanguage = values?.general.language === 'system'
    document.documentElement.lang = systemLanguage && /^ru(-|$)/i.test(navigator.language) ? navigator.language : 'ru'
    document.documentElement.dataset.language = values?.general.language ?? 'ru'
  }, [values?.general.language])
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

function useSystem(group?: SettingsValues) {
  const [info, set] = useState<SystemSettings>()
  useEffect(() => {
    let live = true
    window.flow?.settings.system().then(next => { if (live) set(next) }, () => { if (live) set(undefined) })
    return () => { live = false }
  }, [group])
  return info
}

const themes = [
  { id: 'light', icon: Sun, label: 'Светлая' },
  { id: 'dark', icon: Moon, label: 'Тёмная' },
  { id: 'system', icon: Laptop, label: 'Системная' },
] as const

export function Settings({ values, error, retry, account, initial }: ReturnType<typeof usePreferences> & { account?: AuthStatus; initial?: Group }) {
  const [selected, select] = useState<Group>(initial ?? 'general')
  const [filter, setFilter] = useState('')
  const [status, setStatus] = useState<'idle' | 'pending' | 'saved' | 'failed' | 'memoryFailed'>('idle')
  const serial = useRef(0)
  const system = useSystem(values?.general)
  const groups = groupsFor(filter)

  const section = groups.find(item => item.id === selected) ?? groups[0]
  const group = section?.id
  const current = group && values?.[group === 'agents' ? 'codex' : group]
  useEffect(() => {
    serial.current++
    setStatus('idle')
  }, [group, account?.memoryAccess])
  useEffect(() => {
    setStatus(value => value === 'failed' || value === 'memoryFailed' ? 'idle' : value)
  }, [current])
  const api = window.flow
  if (!api) return <Card>Настройки доступны в настольном приложении «Поток».</Card>
  if (error) return <Card><p role="alert">Не удалось прочитать настройки.</p><Button onClick={retry}>Повторить</Button></Card>
  if (!values) return <p role="status">Загружаем настройки…</p>
  const busy = status === 'pending'
  async function perform(action: () => Promise<unknown>, memory = false) {
    if (busy) return
    const request = ++serial.current
    setStatus('pending')
    try {
      await action()
      if (request === serial.current) setStatus(memory ? 'idle' : 'saved')
    } catch {
      if (request === serial.current) setStatus(memory ? 'memoryFailed' : 'failed')
    }
  }
  const change = (...args: Update) => perform(() => api.settings.set(...args))
  const memoryAction = (method: 'openFolder' | 'reset') => perform(() => api.memory.codex[method](), true)
  const retention = values.data.logRetentionDays ?? 30
  const reserve = values.memory.memoryMinRemaining ?? 30
  const props = { busy, change, system, api, account }
  const smoke = account?.mode === 'smoke'
  const available = account?.memoryAccess === 'ready'
  const remember = available && values.memory.memoryEnabled === true
  return (
    <div className={initial ? 'preferences preferences-standalone' : 'preferences'}>
      {!initial && <div className="preferences-groups">
        <label className="preferences-search">
          <Search size={17} aria-hidden />
          <Field type="search" aria-label="Поиск по настройкам" placeholder="Найти настройку" value={filter}
            onChange={event => setFilter(event.target.value)} />
        </label>
        <nav aria-label="Группы настроек">
          {groups.map(item => (
            <button key={item.id} aria-current={section?.id === item.id ? 'true' : undefined}
              onClick={() => select(item.id)}>
              <item.icon size={18} aria-hidden />{item.title}
            </button>
          ))}
        </nav>
      </div>}
      {section ? (
        <Card className="preferences-form" key={section.id}>
          <header><h2>{section.id === 'memory' ? 'Память Codex' : section.title}</h2><small>{section.source}</small></header>
          {section.id === 'general' && (
            <fieldset disabled={busy} className="theme-picker">
              <legend>Тема оформления</legend>
              <p>Системная тема меняется вместе с оформлением устройства.</p>
              <div>{themes.map(({ id, icon: Icon, label }) => (
                <button type="button" key={id} aria-pressed={values.general.theme === id}
                  onClick={() => void change('general', { theme: id })}>
                  {values.general.theme === id ? <Check size={20} /> : <Icon size={20} />}{label}
                </button>
              ))}</div>
            </fieldset>
          )}
          {section.id === 'general' && <GeneralSettings value={values.general} {...props} />}
          {(section.id === 'codex' || section.id === 'agents') &&
            <RoleSettings value={values.codex} instructions={section.id === 'agents'} {...props} />}
          {section.id === 'codex' && <>
            <label className="preference-row">
              <span>Одновременные прогоны<small>На каждый слот выделяется отдельная рабочая копия. Новый лимит действует сразу. Текущие прогоны продолжат работу.</small></span>
              <select aria-label="Число слотов" value={values.codex.slots ?? 1} disabled={busy}
                onChange={event => void change('codex', { slots: Number(event.target.value) })}>
                {Array.from(new Set([1, 2, 3, 4, 6, 8, values.codex.slots ?? 1])).sort((a, b) => a - b)
                  .map(count => <option key={count} value={count}>{count}</option>)}
              </select>
            </label>
            <div className="preference-row">
              <span>Проверка в браузере<small>Доступ к окну получает один прогон за раз. Остальные могут работать с кодом.</small></span>
              <strong>1 окно</strong>
            </div>
            <div className="preference-row">
              <span>Память Codex в процессах<small>Настройки памяти личных чатов на автоматические прогоны не влияют.</small></span>
              <strong>Выключена</strong>
            </div>
          </>}
          {section.id === 'updates' && system && <div className="preference-row"><span>Компоненты<small>Версии из сборки приложения</small></span>
            <strong>Codex {system.codex} · n8n {system.n8n} · Node.js {system.node}</strong></div>}
          {section.id === 'updates' && <UpdateSettings api={api} busy={busy} key={values.updates.updateChannel}
            save={channel => void change('updates', { updateChannel: channel })} />}
          {section.id === 'memory' && (
            <>
              {account?.mode === 'replay' && <p className="memory-example">Договорённость в записи действует до перезапуска. Для проверки открывается отдельная тестовая папка.
                В личном чате выберите «Показывай суммы в рублях». Затем откройте новый чат и спросите о валюте.
                В примере осталось 65 % лимита. <a href="#/chat">Перейти в чат</a></p>}
              {!available && !smoke && <p className="memory-warning">{account?.memoryAccess === 'differentAccount'
                ? 'Память этого профиля принадлежит другому аккаунту. Войдите через исходный аккаунт ChatGPT.'
                : 'Для работы с памятью нужен подтверждённый аккаунт ChatGPT.'}</p>}
              <label className="preference-row">
                <span>Запоминать чаты<small>{smoke ? 'В проверочном режиме память всегда выключена.' :
                  'Применять память к новым личным чатам и запоминать завершённые разговоры. У процессов память всегда выключена.'}</small></span>
                <input className="flow-switch" type="checkbox" role="switch" aria-label="Память Codex"
                  disabled={busy || !available} checked={remember}
                  onChange={event => void change('memory', { memoryEnabled: event.target.checked })} />
              </label>
              <div className="preference-row">
                <span>Защита от внешних данных<small>Чаты с веб-поиском или вызовами инструментов MCP исключаются из запоминания.</small></span>
                <strong className="memory-protected"><Check size={17} aria-hidden />Всегда включена</strong>
              </div>
              <label className="preference-row">
                <span>Запас лимита<small>Для новых чатов. При меньшем остатке Codex отложит фоновое обновление памяти.</small></span>
                <select aria-label="Запас лимита" disabled={busy || !remember} value={reserve}
                  onChange={event => void change('memory', { memoryMinRemaining: Number(event.target.value) })}>
                  {[...new Set([10, 20, 30, 40, 50, 75, reserve])].sort((a, b) => a - b).map(percent =>
                    <option value={percent} key={percent}>{percent} %</option>)}
                </select>
              </label>
              <div className="memory-actions">
                <Button disabled={busy || !available} onClick={() => void memoryAction('openFolder')}><FolderOpen size={17} aria-hidden />Открыть папку</Button>
                <Button disabled={busy || !available} onClick={() => void memoryAction('reset')}><Trash2 size={17} aria-hidden />Сбросить память Codex</Button>
              </div>
            </>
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
          {accessGroups.includes(section.id) && <AccessPanel group={section.id} value={values[section.id]} {...props} />}
          {section.id === 'watches' && <ObservationSettings value={values.watches} {...props} />}
          {section.id === 'data' && <DataSettings value={values.data} {...props} />}
          <GroupLinks group={section.id} />
          {directories[section.id] && <FileSources group={section.id} api={api} />}
          {!initial && <GroupActions group={section.id} api={api} />}
          <footer role="status" data-state={status}>
            {status === 'idle' && (['packages', 'workflows'].includes(section.id)
              ? 'Работаем с локальным профилем' : 'Изменения сохраняются автоматически')}
            {status === 'pending' && 'Сохраняем…'}
            {status === 'saved' && <><Check size={16} aria-hidden />Сохранено на этом устройстве</>}
            {status === 'memoryFailed' && 'Не удалось выполнить действие с памятью Codex. Повторите попытку.'}
            {status === 'failed' && 'Не удалось сохранить изменения. Попробуйте ещё раз.'}
          </footer>
        </Card>
      ) : <p role="status">Настроек с таким названием нет.</p>}
    </div>
  )
}
