import { useEffect, useRef, useState } from 'react'
import { Button, Notice, Option, Row, Select, Switch } from '@flow/design-system'
import { toolRole, type AccessEdit, type AccessSettings, type ToolPolicy, type ToolRole } from '@flow/shared'
import { Programs, useComputer } from './computer-use'
import { policyNames } from './server-tools'
import { byArea, toolName } from './tool-names'
import { callerNames, type SettingsSection } from './setting-groups'
import type { SettingProps } from './profile-settings'

const sources = { sentry: 'Sentry', gitlab: 'GitLab', jira: 'Jira' }

type Props = { busy: boolean; live: boolean; state: AccessSettings; save: (edit: AccessEdit) => void }
/** Only what can be chosen, by area; a limit of the role is not a control (S8-13). */
export function Policies({ busy, state, save }: Omit<Props, 'live'>) {
  const [role, select] = useState<ToolRole>('chat')
  const areas = byArea(state.tools.filter(item => item.role === role && item.choices.length > 1))
  return <div className="access-rights">
    <Row label="Чьи права">
      <Select aria-label="Чьи права" value={role} onChange={next => select(next as ToolRole)}>
        {toolRole.options.map(role => <Option key={role} value={role}>{callerNames[role]}</Option>)}
      </Select>
    </Row>
    {areas.map(({ title, rows }) => {
      const values = new Set(rows.map(row => row.effective))
      return <details key={title}>
        <summary><strong>{title}</strong><span>{values.size === 1 ? policyNames[[...values][0]!] : 'По-разному'}</span></summary>
        {rows.map(({ name, effective, choices }) => <Row key={name} label={toolName(name)}>
          <Select aria-label={toolName(name)} disabled={busy} value={effective}
            onChange={next => save({ kind: 'tool', epoch: state.epoch, role, name, policy: next as ToolPolicy })}>
            {choices.map(policy => <Option key={policy} value={policy}>{policyNames[policy]}</Option>)}
          </Select>
        </Row>)}
      </details>
    })}
    <Row label="MCP-серверы"><a href="#/extensions/mcp">Права на странице сервера</a></Row>
  </div>
}

function Computer({ state, busy, save, live }: Props) {
  const [status] = useComputer()
  return <>
    <Switch label={live ? 'Работа агента в программах на этом Mac' : 'Окно тестового магазина'}
      hint={live ? 'Чат спрашивает о каждой программе. В Терминал, хранилища паролей, системные настройки и сам «Поток» агент не заходит.' :
        'Перед открытием каждого окна нужно подтверждение во «Входящих». При отзыве доступа текущая проверка остановится.'}
      disabled={busy} checked={state.application} onChange={enabled => save({ kind: 'application', enabled, epoch: state.epoch })} />
    {state.application && status && status.reason !== 'ready' &&
      <Notice kind="warning" action={<a href="#/extensions/connections">Проверить</a>}>Computer Use сейчас недоступен.</Notice>}
    {live && <Programs />}
  </>
}

export const accessGroups: SettingsSection[] = ['permissions', 'computerUse']
export function AccessPanel({ api, group, system }: SettingProps & { group: SettingsSection }) {
  const [access, show] = useState<AccessSettings>()
  const [failed, fail] = useState<'read' | 'edit'>()
  const [busy, wait] = useState(false)
  const [attempt, retry] = useState(0)
  const serial = useRef(0)
  useEffect(() => {
    function load() {
      const request = ++serial.current
      api.settings.access().then(value => {
        if (request === serial.current) { show(value); fail(undefined) }
      }, () => { if (request === serial.current) fail('read') })
    }
    const stop = api.on('settings.accessChanged', load)
    load()
    return () => { ++serial.current; stop() }
  }, [api, attempt])
  async function save(edit: AccessEdit) {
    if (busy) return
    wait(true)
    fail(undefined)
    const request = ++serial.current
    try {
      const result = await api.settings.editAccess(edit)
      if (request === serial.current) show(result)
    } catch {
      // Something else has changed the rights meanwhile: show what holds now and say that this choice did not.
      await api.settings.access().then(value => { show(value); fail('edit') }, () => fail('read'))
    } finally { wait(false) }
  }
  if (failed === 'read') return <Notice kind="error" action={<Button variant="text" onClick={() => retry(attempt + 1)}>Повторить</Button>}>Не удалось прочитать права.</Notice>
  if (!access) return <p role="status">Загружаем права…</p>
  const live = system?.simulated === false
  const props = { busy, live, state: access, save }
  const refused = failed && <Notice kind="error">Право не изменилось. Проверьте его и повторите.</Notice>
  if (group === 'computerUse') return <>{refused}<Computer {...props} /></>
  return <>
    {refused}
    <Policies {...props} />
    {/* The sources are the recorded ones: nothing is polled outside the training profile (S8-04). */}
    {system?.simulated && <>
      <h3>Учебные источники</h3>
      {access.connections.map(({ source, permitted }) => <Switch key={source} disabled={busy} label={sources[source]}
        checked={permitted} onChange={enabled => void save({ kind: 'domain', epoch: access.epoch, enabled, source })} />)}
    </>}
  </>
}
