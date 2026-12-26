import { useEffect, useRef, useState } from 'react'
import { Check, FolderOpen, Laptop, Moon, Search, Sun, Trash2 } from './icons'
import { Button, Card, Field, Option, Select } from '@flow/design-system'
import { MemorySettings } from './memory-settings'
import type { CommData } from './comm-data'
import { ChannelSettings } from './comm-controls'
import { ProfileEditor } from './profile-editor'
import { AgentsTab } from './agents-tab'
import { TeamSettings } from './team-settings'
import { AccessPanel, accessGroups } from './access-settings'
import { ObservationSettings, DataSettings } from './data-settings'
import { BrowserAccounts, BrowserLogins, BrowserSites } from './browser'
import { GeneralSettings, RoleSettings } from './profile-settings'
import { GroupActions, FileSources, GroupLinks } from './setting-details'
import { groupsFor, directories, type SettingsSection } from './setting-groups'
import { DeploymentSettings } from './deployment-settings'
import { ProcessCodexMemory } from './process-codex-memory'
import { CompanyConnections } from './company-connections'
import type { usePreferences } from './preferences'
import type { SystemSettings, AuthStatus, RequestArgs, SettingsValues } from '@flow/shared'
import { UpdateSettings } from './updates'
import './settings.css'

type Group = SettingsSection
type Update = RequestArgs<'settings.set'>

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

export function Settings({ values, error, retry, account, initial, start, channels }: ReturnType<typeof usePreferences> & { account?: AuthStatus; initial?: Group; start?: Group; channels?: CommData }) {
  const [selected, select] = useState<Group>(initial ?? start ?? 'general')
  const [filter, setFilter] = useState('')
  const [status, setStatus] = useState<'idle' | 'pending' | 'saved' | 'failed' | 'memoryFailed'>('idle')
  const serial = useRef(0)
  const system = useSystem(values?.general)
  const groups = groupsFor(filter)

  const section = groups.find(item => item.id === selected) ?? groups[0]
  const group = section?.id
  const current = group && group !== 'deployment' ? values?.[group === 'agents' ? 'codex' : group] : undefined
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
          {section.id === 'agents' && (initial ? <AgentsTab presets={values.codex.presets} account={account} api={api} /> : <ProfileEditor />)}
          {(section.id === 'codex' || section.id === 'agents') &&
            <RoleSettings value={values.codex} instructions={section.id === 'agents'} {...props} />}
          {section.id === 'codex' && <>
            <label className="preference-row">
              <span>Одновременные прогоны<small>На каждый слот выделяется отдельная рабочая копия. Новый лимит действует сразу. Текущие прогоны продолжат работу.</small></span>
              <Select aria-label="Число слотов" value={values.codex.slots ?? 1} disabled={busy}
                onChange={next => void change('codex', { slots: Number(next) })}>
                {Array.from(new Set([1, 2, 3, 4, 6, 8, values.codex.slots ?? 1])).sort((a, b) => a - b)
                  .map(count => <Option key={count} value={count}>{count}</Option>)}
              </Select>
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
                В личном чате выберите «Показывай суммы в рублях». Затем начните новую сессию и спросите о валюте.
                В примере осталось 65 % лимита. <a href="#/overview">Перейти в чат</a></p>}
              {!available && !smoke && <p className="memory-warning">{account?.memoryAccess === 'differentAccount'
                ? 'Память этого профиля принадлежит другому аккаунту. Войдите через исходный аккаунт ChatGPT.'
                : 'Для работы с памятью нужен подтверждённый аккаунт ChatGPT.'}</p>}
              <label className="preference-row">
                <span>Запоминать чаты<small>{smoke ? 'В проверочном режиме память всегда выключена.' :
                  'Применять память к новым личным чатам и запоминать завершённые разговоры. Память процессов хранится отдельно.'}</small></span>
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
                <Select aria-label="Запас лимита" disabled={busy || !remember} value={reserve}
                  onChange={next => void change('memory', { memoryMinRemaining: Number(next) })}>
                  {[...new Set([10, 20, 30, 40, 50, 75, reserve])].sort((a, b) => a - b).map(percent =>
                    <Option value={percent} key={percent}>{percent} %</Option>)}
                </Select>
              </label>
              <div className="memory-actions">
                <Button disabled={busy || !available} onClick={() => void memoryAction('openFolder')}><FolderOpen size={17} aria-hidden />Открыть папку</Button>
                <Button disabled={busy || !available} onClick={() => void memoryAction('reset')}><Trash2 size={17} aria-hidden />Сбросить память Codex</Button>
              </div>
              <ProcessCodexMemory />
              <MemorySettings />
            </>
          )}
          {section.id === 'data' && (
            <>
              <label className="preference-row">
                <span>Подробность журнала<small>Какие события записывать в файл сеанса.</small></span>
                <Select aria-label="Подробность журнала" disabled={busy} value={values.data.logLevel}
                  onChange={next => void change('data', { logLevel: next === 'debug' ? 'debug' : 'info' })}>
                  <Option value="info">Основные события</Option>
                  <Option value="debug">Для отладки</Option>
                </Select>
              </label>
              <label className="preference-row">
                <span>Срок до архивации<small>Сколько хранить журналы без сжатия.</small></span>
                <Select aria-label="Срок до архивации" disabled={busy} value={retention}
                  onChange={next => void change('data', { logRetentionDays: Number(next) })}>
                  {[...new Set([7, 14, 30, 60, 90, retention])].sort((a, b) => a - b).map(days =>
                    <Option value={days} key={days}>{days} дн.</Option>)}
                </Select>
              </label>
            </>
          )}
          {section.id === 'packages' && <TeamSettings />}
          {section.id === 'deployment' && <DeploymentSettings api={api} />}
          {section.id === 'connectors' && <CompanyConnections />}
          {section.id === 'connectors' && (account?.mode === 'replay' || account?.mode === 'live') && <ChannelSettings data={channels}/>}
          {section.id !== 'deployment' && accessGroups.includes(section.id) && <AccessPanel group={section.id} value={values[section.id]} standalone={!!initial} {...props} />}
          {section.id === 'watches' && <ObservationSettings value={values.watches} {...props} />}
          {section.id === 'computerUse' && <><BrowserSites /><BrowserAccounts /><BrowserLogins /></>}
          {section.id === 'data' && <DataSettings value={values.data} {...props} />}
          {section.id !== 'deployment' && <>
            <GroupLinks group={section.id} />
            {!['mcp', 'packages'].includes(section.id) && directories[section.id] && <FileSources group={section.id} api={api} />}
            {!initial && <GroupActions group={section.id} api={api} />}
          </>}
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
