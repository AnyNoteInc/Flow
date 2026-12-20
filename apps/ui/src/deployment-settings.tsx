import { useState, type FormEvent } from 'react'
import { Button, Field } from '@flow/design-system'
import { teamEnrollInput, type DeploymentMode, type DeploymentView, type FlowApi } from '@flow/shared'
import { connectionProblems, useDeployment } from './deployment'
import { Switch } from './profile-settings'

const modes = [
  { id: 'solo', label: 'Соло', text: 'Процессы и агенты работают только на этом устройстве.' },
  { id: 'team', label: 'Команда', text: 'Процессы команды публикуются на сервер. Решения по ним приходят во «Входящие».' },
] as const
const enrollProblems: Record<NonNullable<DeploymentView['problem']>, string> = {
  code: 'Код приглашения не подошёл. Попросите у администратора новый код.',
  untrusted: 'Сертификат сервера не прошёл проверку. Для стенда нужен файл центра сертификации в профиле «Потока».',
  unreachable: 'Сервер не отвечает. Проверьте адрес и запущен ли стенд.',
  incompatible: 'Сервер использует другую версию протокола.',
}

// The address is stored as an origin with a trailing slash; people type it without one.
export function normalizeServer(value: string) {
  const text = value.trim()
  if (!URL.canParse(text)) return text
  const url = new URL(text)
  return url.pathname === '/' && !url.search && !url.hash ? url.origin + '/' : text
}

function statusText(view: DeploymentView) {
  const { status } = view
  if (view.mode === 'solo' && !view.enrolled) return 'Устройство не подключено к серверу команды.'
  switch (status.state) {
    case 'solo': return view.enrolled ? 'Устройство подключено. Включите режим «Команда», чтобы работать с сервером.' : 'Устройство не подключено к серверу команды.'
    case 'connecting': return 'Проверяем связь с сервером…'
    case 'online': return 'Подключено' + (status.user ? ' · ' + status.user.name : '') + (status.version ? ' · сервер ' + status.version : '')
    default: return connectionProblems[status.state] ?? ''
  }
}

export function DeploymentSettings({ api }: { api: FlowApi }) {
  const { view, failed, update } = useDeployment()
  const [server, setServer] = useState<string>()
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  if (failed) return <p role="alert">Не удалось прочитать режим развёртывания.</p>
  if (!view) return <p role="status">Читаем режим развёртывания…</p>
  async function run(action: () => Promise<DeploymentView>, failure: string) {
    if (busy) return
    setBusy(true)
    setError('')
    try { update(await action()) } catch { setError(failure) } finally { setBusy(false) }
  }
  function enroll(event: FormEvent) {
    event.preventDefault()
    const input = teamEnrollInput.safeParse({ server: normalizeServer(server ?? view?.server ?? ''), code: code.trim().toUpperCase() })
    if (!input.success) {
      const field = input.error.issues[0]?.path[0]
      setError(field === 'server' ? 'Укажите адрес сервера вида https://адрес:порт.' : 'Код приглашения состоит из четырёх групп по четыре символа.')
      return
    }
    void run(async () => {
      const next = await api.team.enroll(input.data)
      if (!next.problem) setCode('')
      return next
    }, 'Не удалось подключить устройство. Повторите попытку.')
  }
  const choose = (mode: Exclude<DeploymentMode, 'local'>) => run(() => api.team.mode(mode), 'Не удалось сменить режим.')
  const forget = () => run(() => api.team.forget(), 'Не удалось отключить устройство.')
  const relayEvents = (enabled: boolean) => run(() => api.team.relayEvents(enabled), 'Не удалось изменить подписку на события relay.')
  return <div className="deployment-settings">
    <fieldset disabled={busy} className="theme-picker">
      <legend>Режим</legend>
      <p>{modes.find(mode => mode.id === view.mode)?.text}</p>
      <div>{modes.map(mode => (
        <button type="button" key={mode.id} aria-pressed={view.mode === mode.id}
          disabled={mode.id === 'team' && !view.enrolled} onClick={() => void choose(mode.id)}>{mode.label}</button>
      ))}</div>
    </fieldset>
    <div className="preference-row">
      <span>Сервер команды<small>{view.server ?? 'Не указан'}</small></span>
      <strong role="status" data-state={view.status.state}>{statusText(view)}</strong>
    </div>
    {view.enrolled && <Switch label="События relay для личных процессов"
      hint="Webhook из Sentry, Jira и GitLab приходят через сервер команды по ключу устройства. Работает в режиме «Команда»."
      checked={view.relayEvents === true} disabled={busy || view.mode !== 'team'} onChange={enabled => void relayEvents(enabled)} />}
    {view.enrolled ? <div className="preference-row">
      <span>Устройство<small>Ключ устройства хранится в хранилище ключей ОС. После отключения режим вернётся к «Соло».</small></span>
      <Button variant="text" disabled={busy} onClick={() => void forget()}>Отключить устройство</Button>
    </div> : <form className="deployment-enroll" onSubmit={enroll}>
      <p>Попросите у администратора адрес сервера и одноразовый код приглашения.</p>
      <label>Адрес сервера
        <Field type="url" inputMode="url" autoComplete="off" spellCheck={false} placeholder="https://127.0.0.1:8443"
          value={server ?? view.server ?? ''} disabled={busy} onChange={event => setServer(event.target.value)} />
      </label>
      <label>Код приглашения
        <Field autoComplete="off" spellCheck={false} placeholder="XXXX-XXXX-XXXX-XXXX" maxLength={19}
          value={code} disabled={busy} onChange={event => setCode(event.target.value)} />
      </label>
      <Button type="submit" variant="primary" disabled={busy || !code.trim()}>{busy ? 'Подключаем…' : 'Подключить устройство'}</Button>
    </form>}
    {view.problem && !error && <p role="alert">{enrollProblems[view.problem]}</p>}
    {error && <p role="alert">{error}</p>}
  </div>
}
