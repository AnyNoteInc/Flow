import { useEffect, useRef, useState } from 'react'
import { Button, Chip, Field, Option, Select } from '@flow/design-system'
import {
  toolRole, type AccessEdit, type AccessSettings, type ComputerUseStatus, type ToolPolicy, type ToolRole,
} from '@flow/shared'
import { ExternalPolicies } from './external-policies'
import { McpServers, ServersTab } from './mcp-servers'
import { roleNames, type SettingsSection } from './setting-groups'
import { Switch, type SettingProps } from './profile-settings'

const sources = { sentry: 'Sentry', gitlab: 'GitLab', jira: 'Jira' }
const roles = { ...roleNames, chat: 'Чат', assistant: 'Помощник процесса' }
const policies = { allow: 'Разрешить', ask: 'Спросить', deny: 'Запретить' }

type Props = { busy: boolean; live: boolean; state: AccessSettings; save: (edit: AccessEdit) => void }
function Policies({ busy, state, save }: Omit<Props, 'live'>) {
  const [role, select] = useState<ToolRole>('chat')
  const [filter, search] = useState('')
  const rows = state.tools.filter(item => item.role === role &&
    (item.name + ' ' + item.description).toLowerCase().includes(filter.trim().toLowerCase()))
  return <>
    <h3>Доступ к инструментам</h3>
    <div className="preference-actions">
      <Select aria-label="Чьи права" value={role} onChange={next => select(next as ToolRole)}>
        {toolRole.options.map(role => <Option key={role} value={role}>{roles[role]}</Option>)}
      </Select>
      <Field type="search" aria-label="Поиск инструмента" placeholder="Найти инструмент" value={filter}
        onChange={e => search(e.target.value)} />
    </div>
    <p className="preference-caption">Изменения отзывают текущие разрешения. Следующий вызов проходит новую проверку.
      Недоступные для роли действия заблокированы. Инструменты наблюдений в чате доступны только в режиме «Наблюдения».</p>
    {rows.length ? <div className="settings-policies">
      {rows.map(item => <label key={item.name} className="preference-row">
        <span>{item.description}<small><code>{item.name}</code>{item.choices.length === 1 && ' · Ограничение роли'}</small></span>
        <Select disabled={busy || item.choices.length === 1} value={item.effective} aria-label={item.name}
          onChange={next => save({ kind: 'tool', epoch: state.epoch, role, name: item.name, policy: next as ToolPolicy })}>
          {item.choices.map(policy => <Option key={policy} value={policy}>{policies[policy]}</Option>)}
        </Select>
      </label>)}
    </div> : <p>Нет подходящих инструментов.</p>}
  </>
}

function Computer({ state, busy, save, api, live }: Props & Pick<SettingProps, 'api'>) {
  const [status, set] = useState<ComputerUseStatus>()
  useEffect(() => {
    let initial = true
    const stop = api.on('computerUse.changed', value => { initial = false; set(value) })
    api.computerUse.status().then(value => { if (initial) set(value) }, () => { if (initial) set(undefined) })
    return () => { initial = false; stop() }
  }, [api])
  return <>
    <div className="preference-row"><span>Computer Use{!live && <small>Профиль браузера · state/browser/</small>}</span>
      <Chip>{!state.application ? 'Запрещено' : status?.reason === 'ready' ? 'Готово' : 'Ограниченный режим'}</Chip></div>
    <Switch label={live ? 'Проверка приложений во встроенном браузере и чтение почты через Computer Use' : 'Окно тестового магазина'}
      hint={live ? 'Каждая проверка требует решения во «Входящих». Computer Use не управляет самим «Потоком». Доступ к Apple Mail для сводок нужно подтвердить при публикации процесса.' :
        'Перед открытием каждого окна нужно подтверждение во «Входящих». При отзыве доступа текущая проверка остановится.'}
      disabled={busy} checked={state.application} onChange={enabled => save({ kind: 'application', enabled, epoch: state.epoch })} />
  </>
}

export const accessGroups: SettingsSection[] = ['mcp', 'permissions', 'computerUse']
/** `standalone`: the group is a tab of «Расширения», with the list and details of S7-12. */
export function AccessPanel({ api, group, system, standalone }: SettingProps & { group: SettingsSection; standalone?: boolean }) {
  const [access, show] = useState<AccessSettings>()
  const [failed, fail] = useState(false)
  const [busy, wait] = useState(false)
  const [attempt, retry] = useState(0)
  const serial = useRef(0)
  useEffect(() => {
    if (!system) return
    function load() {
      const request = ++serial.current
      api.settings.access().then(value => {
        if (request === serial.current) { show(value); fail(false) }
      }, () => { if (request === serial.current) fail(true) })
    }
    const stop = api.on('settings.accessChanged', load)
    load()
    return () => { ++serial.current; stop() }
  }, [api, system, attempt])
  async function save(edit: AccessEdit) {
    if (busy) return
    wait(true)
    fail(false)
    const request = ++serial.current
    try {
      const result = await api.settings.editAccess(edit)
      if (request === serial.current) show(result)
    } catch { if (request === serial.current) fail(true) }
    finally { wait(false) }
  }
  if (failed) return <div role="alert">Не удалось применить права. Обновите сведения.
    <Button onClick={() => retry(attempt + 1)}>Повторить</Button></div>
  if (!access) return <p>Загружаем права…</p>
  const live = system?.simulated === false
  const props = { busy, live, state: access, save }
  switch (group) {
    case 'computerUse': return <Computer api={api} {...props} />
    case 'mcp': return <>{standalone ? <ServersTab live={live} /> : <McpServers live={live} />}<Policies {...props} /></>
    case 'permissions': return <>
      {/* The sources are the recorded ones: nothing is polled outside the training profile (S8-04). */}
      {!live && <>
        <ExternalPolicies />
        <h3>Разрешённые источники</h3>
        <p className="preference-caption">Домены обозначают локальные источники. Доступ к внешней сети закрыт.</p>
        {access.connections.map(({ source, permitted }) => <Switch key={source} disabled={busy} label={source + '.invalid'}
          hint={sources[source] + ' · чтение, наблюдения и связанные шаги'} checked={permitted}
          onChange={enabled => void save({ kind: 'domain', epoch: access.epoch, enabled, source })} />)}
      </>}
      <Policies {...props} />
    </>
    default: return null
  }
}
