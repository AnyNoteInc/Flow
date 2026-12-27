import { useEffect, useRef, useState } from 'react'
import { Check, Search } from './icons'
import { Button, Card, Field, Option, Select } from '@flow/design-system'
import { MemorySettings } from './memory-settings'
import { AgentsTab } from './agents-tab'
import { AccessPanel, accessGroups } from './access-settings'
import { McpServers } from './mcp-servers'
import { ObservationSettings, DataSettings } from './data-settings'
import { BrowserAccounts, BrowserLogins, BrowserSites } from './browser'
import { GeneralSettings, RoleSettings } from './profile-settings'
import { GroupLinks } from './setting-details'
import { groupsFor, standalone, type SettingsSection } from './setting-groups'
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

export function Settings({ values, error, retry, account, initial, start }: ReturnType<typeof usePreferences> & { account?: AuthStatus; initial?: Group; start?: Group }) {
  const [selected, select] = useState<Group>(initial ?? start ?? 'general')
  const [filter, setFilter] = useState('')
  const [status, setStatus] = useState<'idle' | 'pending' | 'saved' | 'failed' | 'memoryFailed'>('idle')
  const serial = useRef(0)
  const system = useSystem(values?.general)
  const groups = groupsFor(filter)

  const section = initial ? standalone(initial) : groups.find(item => item.id === selected) ?? groups[0]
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
  const retention = values.data.logRetentionDays ?? 30
  const props = { busy, change, system, api, account }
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
          {!initial && <header><h2>{section.title}</h2></header>}
          {section.id === 'general' && <GeneralSettings value={values.general} {...props} />}
          {section.id === 'agents' && <AgentsTab value={values.codex} {...props} />}
          {section.id === 'codex' && <>
            <RoleSettings value={values.codex} {...props} />
            <label className="preference-row">
              <span>Одновременные прогоны<small>На каждый слот выделяется отдельная рабочая копия. Новый лимит действует сразу. Текущие прогоны продолжат работу.</small></span>
              <Select aria-label="Число слотов" value={values.codex.slots ?? 1} disabled={busy}
                onChange={next => void change('codex', { slots: Number(next) })}>
                {Array.from(new Set([1, 2, 3, 4, 6, 8, values.codex.slots ?? 1])).sort((a, b) => a - b)
                  .map(count => <Option key={count} value={count}>{count}</Option>)}
              </Select>
            </label>
          </>}
          {section.id === 'updates' && <UpdateSettings api={api} values={values.updates} busy={busy} save={patch => void change('updates', patch)} system={system} />}
          {section.id === 'memory' && <MemorySettings value={values.memory} act={action => void perform(action, true)} {...props} />}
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
          {section.id === 'mcp' && <McpServers account={account} />}
          {accessGroups.includes(section.id) && <AccessPanel group={section.id} value={values[section.id]} {...props} />}
          {section.id === 'watches' && <ObservationSettings value={values.watches} {...props} />}
          {section.id === 'computerUse' && <><BrowserSites /><BrowserAccounts /><BrowserLogins /></>}
          {section.id === 'data' && <DataSettings value={values.data} {...props} />}
          <GroupLinks group={section.id} />
          <footer role="status" data-state={status}>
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
