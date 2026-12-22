import { useEffect, useRef, useState } from 'react'
import { Accessibility, AlertCircle, ArrowUpRight, CheckCircle2, CircleDashed, Download, Monitor,
  MonitorCheck, Plug, Puzzle, RefreshCw, ShieldCheck, type MaterialIcon } from './icons'
import { Button, Card, Chip } from '@flow/design-system'
import type { ComputerUseStatus } from '@flow/shared'
import type { CommData } from './comm-data'
import { ChannelSettings } from './comm-controls'
import { CodexAccount } from './codex-account'
import type { AccountControl } from './account'
import { ProfileEditor } from './profile-editor'
import { TeamSettings } from './team-settings'
import { McpServers } from './mcp-servers'
import { ConfigPanel } from './config'
import './connections.css'

type Reason = ComputerUseStatus['reason']
const interfaceLimit = 'Шаги в браузере и приложениях, включая проверку интерфейса, недоступны. Текстовый чат работает.'
const messages: Record<Reason, [string, string]> = {
  offline: ['Сервер Codex недоступен', 'Чат и шаги с агентами приостановлены. Входящие, журналы и локальные настройки доступны.'],
  signedOut: ['Войдите через ChatGPT', 'Для чата и работы с интерфейсом подключите аккаунт Codex. Локальные настройки доступны без входа.'],
  apiKey: ['Вход по ключу API', 'Для управления приложениями нужен вход через ChatGPT. Переписка с Codex по ключу доступна.'],
  provider: ['Внутренний провайдер', 'Поддержка Computer Use зависит от корпоративного сервера. Код и ревью остаются внутри периметра.'],
  unsupported: ['Платформа без Computer Use', 'На этой системе недоступны шаги с интерфейсом. Можно работать в чате.'],
  smoke: ['Проверка входа в ChatGPT', 'Разрешён один вид тестового сообщения. Память, внешние инструменты и управление компьютером отключены.'],
  catalog: ['Каталог плагинов не найден', 'Установите поддерживаемое приложение ChatGPT или Codex. ' + interfaceLimit],
  missing: ['Установите Computer Use', interfaceLimit],
  disabled: ['Плагин Computer Use выключен', 'Включите плагин для работы с интерфейсом. Текстовый чат доступен.'],
  blocked: ['Computer Use запрещён политикой', 'Доступ к плагину ограничен для этого аккаунта. Уточните настройки у администратора.'],
  server: ['Сервер Computer Use не отвечает', 'Плагин установлен, но Codex не получил список инструментов. Проверьте версию ChatGPT и повторите подключение.'],
  serverDisabled: ['Сервер Computer Use выключен', 'Плагин установлен. Codex сообщает, что его сервер MCP выключен. Для работы с экраном нужна версия плагина с доступным сервером. После обновления проверьте статус.'],
  permissions: ['Нужны разрешения macOS', 'Для работы с интерфейсом разрешите запись экрана и универсальный доступ. До этого доступен текстовый чат.'],
  unknown: ['Не удалось проверить плагин', 'Повторите проверку. Пока связь с плагином не подтверждена, работа с интерфейсом недоступна.'],
  ready: ['Проверки Computer Use пройдены', 'Codex видит плагин и его инструменты. Проверка не запускает управление компьютером.'],
}

export function ConnectionNotice({ status }: { status: ComputerUseStatus }) {
  const [title, detail] = messages[status.reason]
  const ok = status.reason === 'ready'
  const Icon = ok ? CheckCircle2 : AlertCircle
  return (
    <div className="connection-notice" data-ready={ok} role="status">
      <Icon size={21} aria-hidden />
      <div>
        <strong>{!ok && status.reason !== 'smoke' ? 'Ограниченный режим · ' : ''}{title}</strong>
        <p>{status.simulated ? 'Показан пример подключения. Системные разрешения и установленные приложения не проверяются.' : detail}</p>
      </div>
    </div>
  )
}

function CheckRow({ icon: Icon, name, state, value, action }: {
  icon: MaterialIcon
  name: string
  state?: boolean
  value: string
  action?: React.ReactNode
}) {
  const Indicator = state === undefined ? CircleDashed : state ? CheckCircle2 : AlertCircle
  return <div className="computer-row">
    <dt><Icon size={17} aria-hidden />{name}</dt>
    <dd data-result={state}>
      <Indicator size={15} aria-hidden />{value}{action}
    </dd>
  </div>
}

function Computer({ account }: AccountControl) {
  const [status, setStatus] = useState<ComputerUseStatus>()
  const [working, setWorking] = useState<'status' | 'install'>()
  const [error, setError] = useState<string>()
  const serial = useRef(0)
  const api = window.flow

  useEffect(() => {
    if (!api) return
    const request = ++serial.current
    setError(undefined)
    setStatus(undefined)
    const stop = api.on('computerUse.changed', value => {
      serial.current++
      setStatus(value)
      setError(undefined)
    })
    api.computerUse.status().then(value => {
      if (request === serial.current) setStatus(value)
    }, () => { if (request === serial.current) setError('Не удалось получить состояние Computer Use.') })
    return () => { serial.current++; stop() }
  }, [api, account?.available, account?.method, account?.online])

  async function run(method: 'status' | 'install') {
    if (!api || working) return
    setWorking(method)
    setError(undefined)
    const request = ++serial.current
    try {
      const value = await api.computerUse[method]()
      if (request === serial.current) setStatus(value)
    } catch {
      if (request !== serial.current) return
      setError(method === 'install' ? 'Не удалось подключить плагин. Проверьте подпись и версию ChatGPT или Codex.' :
        'Не удалось получить состояние Computer Use.')
    } finally { setWorking(undefined) }
  }
  function settings(permission: 'screen' | 'accessibility') {
    return <button type="button" className="open-privacy" aria-label={permission === 'screen' ?
      'Открыть настройки записи экрана' : 'Открыть настройки универсального доступа'}
      onClick={() => { void api?.computerUse.openSettings(permission).catch(() => setError('Откройте системные настройки macOS вручную.')) }}>
      <ArrowUpRight size={16} aria-hidden />
    </button>
  }

  const known = !!status && !['offline', 'signedOut', 'apiKey', 'provider', 'smoke', 'unsupported', 'unknown'].includes(status.reason)
  const enabled = known && status?.pluginInstalled && status.pluginEnabled
  const mac = status?.platform === 'darwin' && status.reason !== 'smoke'
  const installLabel = status?.reason === 'server' ? 'Перезагрузить MCP' :
    status?.reason === 'disabled' ? 'Включить Computer Use' : 'Установить Computer Use'

  return (
    <>
      {status && <ConnectionNotice status={status} />}
      <Card className="config computer-card">
        <header>
          <h2>Computer Use</h2>
          {status && <Chip>{status.platform === 'darwin' ? 'macOS' : status.platform === 'win32' ? 'Windows' :
            status.platform === 'linux' ? 'Linux' : 'Другая система'}</Chip>}
        </header>
        {!api ? <p>Проверка доступна в настольном приложении «Поток».</p> : !status ?
          !error && <p role="status">Проверяем плагин и разрешения…</p> : <>
          <dl className="computer-checks">
            <CheckRow name="Плагин Codex" icon={Puzzle} state={known ? enabled : undefined}
              value={!known ? 'Нет данных' : status.reason === 'blocked' ? 'Заблокирован' :
                !status.pluginInstalled ? 'Не установлен' : !enabled ? 'Выключен' : status.version ? 'v' + status.version : 'Установлен'} />
            <CheckRow name="Сервер MCP" icon={Plug} state={enabled ? status.mcpReady : undefined}
              value={!enabled ? 'Нет данных' : status.mcpReady ? 'На связи' : status.reason === 'serverDisabled' ? 'Выключен' : 'Не отвечает'} />
            {mac && <>
              <CheckRow name="Запись экрана" icon={Monitor} state={status.screenRecording}
                value={status.screenRecording ? 'Разрешена' : 'Нет доступа'}
                action={!status.simulated && !status.screenRecording && settings('screen')} />
              <CheckRow name="Универсальный доступ" icon={Accessibility} state={status.accessibility}
                value={status.accessibility ? 'Разрешён' : 'Нет доступа'}
                action={!status.simulated && !status.accessibility && settings('accessibility')} />
            </>}
          </dl>
          {mac && !status.simulated && <p>Указаны права «Потока» в macOS. Собственные разрешения плагина могут потребоваться отдельно.</p>}
          {status.platform === 'win32' && <p>В Windows нужен активный рабочий стол. Плагин может занять мышь и клавиатуру.</p>}
        </>}
        {api && <div className="account-actions">
          {status?.canInstall && <Button variant="primary" disabled={!!working} onClick={() => void run('install')}>
            <Download size={16} aria-hidden />{working === 'install' ? 'Подключаем…' : status.simulated ? 'Проверить установку на записи' : installLabel}
          </Button>}
          <Button disabled={!!working} onClick={() => void run('status')}>
            <RefreshCw size={16} aria-hidden />{working === 'status' ? 'Проверяем…' : 'Обновить статус'}
          </Button>
        </div>}
        {error && <p role="alert">{error}</p>}
      </Card>
    </>
  )
}

export function Connections({ channels,...props }: AccountControl & { channels?: CommData }) {
  const [open, show] = useState(false)
  const [agents, expand] = useState(false)
  return <>
    <div className="connection-grid">
      <CodexAccount {...props} />
      <Computer {...props} />
    </div>
    {(props.account?.mode === 'replay' || props.account?.mode === 'live') && <ChannelSettings data={channels}/>}
    {props.account && <McpServers live={props.account.mode === 'live'} />}
    <details className="preference-note" onToggle={event => show(event.currentTarget.open)}>
      <summary>Наборы команды</summary>
      {open && <TeamSettings />}
    </details>
    <details className="preference-note" onToggle={event => expand(event.currentTarget.open)}>
      <summary>Профили и скиллы</summary>
      {agents && <ProfileEditor />}
    </details>
    <ConfigPanel />
  </>
}

export function BrowserReadiness(props: AccountControl) {
  return <>
    <Card className="config browser-access">
      <header><h2><MonitorCheck size={21} aria-hidden />Браузер агента</h2><Chip>Нет активных задач</Chip></header>
      <p>Здесь появится отдельное окно для веб-задач. Ваш личный браузер и его вкладки не используются.</p>
      <a href="#/connections"><ShieldCheck size={16} aria-hidden />Настроить подключение Codex</a>
    </Card>
    <Computer {...props} />
  </>
}
