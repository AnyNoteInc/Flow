import { useEffect, useRef, useState } from 'react'
import { Button, Chip, Field, Option, Select } from '@flow/design-system'
import {
  sourceKind, toolRole, type AccessEdit, type AccessSettings, type ComputerUseStatus, type SettingsGroup,
  type ToolPolicy, type ToolRole, type SourceKind, type SourcePreference,
} from '@flow/shared'
import { ExternalPolicies } from './external-policies'
import { McpServers, ServersTab } from './mcp-servers'
import { Repositories } from './repositories'
import { roleNames } from './setting-groups'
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

function Connections({ state, busy, save, live }: Props) {
  const [source, pick] = useState<SourceKind>('jira')
  const item = state.connections.find(row => row.source === source)
  if (!item) return <p>Настройки источника недоступны.</p>
  const { enabled, minutes, useReference } = item
  const name = sources[source]
  const patch = (values: Partial<SourcePreference>) => save({ kind: 'source', epoch: state.epoch,
    connection: { enabled, minutes, useReference, source, ...values } })
  return <>
    <div className="preference-roles" role="group" aria-label={live ? 'Источники событий' : 'Тестовые источники'}>
      {sourceKind.options.map(key => <Button key={key} variant={key === source ? 'tonal' : 'text'}
        aria-pressed={source === key} onClick={() => pick(key)}>{sources[key]}</Button>)}
    </div>
    <div className="preference-row"><span>{live ? name : name + ' · billing'}<small>{live ? 'События системы компании из сохранённого подключения' : 'Тестовые события из локального источника'}</small></span>
      <Chip>{!item.permitted ? 'Нет доступа' : !enabled ? 'Выключено' : item.online ? 'Подключено' : 'Нет связи'}</Chip>
    </div>
    <Switch label={'Опрос ' + name} hint="Одна проверка обслуживает правила и наблюдения."
      checked={enabled} disabled={busy || !item.permitted} onChange={enabled => patch({ enabled })} />
    <label className="preference-row">
      <span>Интервал опроса<small>С учётом минимального интервала наблюдений — {item.effectiveMinutes} мин.</small></span>
      <Select aria-label={'Интервал ' + name} value={minutes} disabled={busy} onChange={next => patch({ minutes: Number(next) })}>
        {[1, 2, 3, 4, 5].map(value => <Option key={value} value={value}>{value} мин.</Option>)}
      </Select>
    </label>
    {!live && <Switch label="Ссылка на секрет" hint={'${secret:' + source + '} · Сохраняется только имя ссылки. Тестовый источник не читает значение.'}
      checked={useReference} disabled={busy} onChange={useReference => patch({ useReference })} />}
    {!item.permitted && <p className="preference-note">Доступ закрыт в группе «Права и безопасность».</p>}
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

export const accessGroups: SettingsGroup[] = ['mcp', 'permissions', 'computerUse', 'repos', 'connectors']
/** `standalone`: the group is a tab of «Расширения», with the list and details of S7-12. */
export function AccessPanel({ api, group, system, standalone }: SettingProps & { group: SettingsGroup; standalone?: boolean }) {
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
    const stop = [api.on('settings.accessChanged', load), api.on('connector.status', load),
      api.on('settings.changed', event => { if (event.group === 'watches') load() })]
    load()
    return () => { ++serial.current; stop.forEach(remove => remove()) }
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
    case 'connectors': return <Connections {...props} />
    case 'mcp': return <>{standalone ? <ServersTab live={live} /> : <McpServers live={live} />}<Policies {...props} /></>
    case 'permissions': return <>
      {!live && <ExternalPolicies />}
      <h3>Разрешённые источники</h3>
      <p className="preference-caption">{live ? 'Адреса систем задаются в подключениях компании. Выключенный источник не опрашивается, а связанные шаги процессов останавливаются.' :
        'Домены обозначают локальные источники. Доступ к внешней сети закрыт.'}</p>
      {access.connections.map(({ source, permitted }) => <Switch key={source} disabled={busy} label={live ? sources[source] : source + '.invalid'}
        hint={sources[source] + ' · чтение, наблюдения и связанные шаги'} checked={permitted}
        onChange={enabled => void save({ kind: 'domain', epoch: access.epoch, enabled, source })} />)}
      <Policies {...props} />
    </>
    case 'repos': return <>
      {!live && <Switch label="billing-api" hint="Ветка main · Чтение трёх учебных файлов в режиме «Вопросы по коду»."
        checked={access.repo} disabled={busy} onChange={enabled => void save({ kind: 'repo', epoch: access.epoch, enabled })} />}
      <Repositories />
    </>
    default: return null
  }
}
