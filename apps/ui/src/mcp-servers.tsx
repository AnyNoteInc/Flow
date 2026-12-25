import { useEffect, useRef, useState } from 'react'
import { Button, Chip } from '@flow/design-system'
import type { FlowApi, ServerAuthentication, ServerCard, ServerDecision, ServerDirectory, ServerImports } from '@flow/shared'
import { useOwnerGeneration } from './owner'
import { serverRoles } from './setting-groups'
import './settings.css'

const statuses = { unknown: 'Нужен список', pending: 'Не подтверждён', approved: 'Подтверждён', revoked: 'Доступ отозван',
  unsupported: 'Недоступен в учебном профиле', offline: 'Шлюз недоступен' }
const localAccess: Record<string, string> = {
  okno: 'perry tools okno mcp serve · календарь и список папок, без содержимого почты',
  obsidian: 'mcpvault/dist/server.js · чтение заметок из хранилища Obsidian в iCloud',
  grafana: 'mcp-grafana --disable-write · поиск дашбордов и метрик',
}
const origins = { user: 'Ваш файл', 'built-in': 'Встроенный', team: 'Набор команды', repo: 'Репозиторий' }

type AuthAction = ServerAuthentication['action']
type AuthNotice = Pick<ServerCard, 'revision' | 'digest'> & { message: string } | { error: string }

export function Context7Actions({ live, card, busy, notice, onAction }: {
  live: boolean; card: Pick<ServerCard, 'path' | 'oauth' | 'status' | 'revision' | 'digest'>; busy: boolean
  notice?: AuthNotice; onAction: (action: AuthAction) => void
}) {
  const [leaving, confirm] = useState(false)
  if (!live || card.oauth !== 'context7' || card.path !== 'mcp/context7.toml') return null
  const disabled = busy || card.status === 'offline'
  return <>
    <p>Вход в Context7 откроется в браузере. После входа запросите список инструментов и подтвердите версию заново.</p>
    {leaving ? <div className="preference-actions">
      <span>Удалить сохранённый вход в Context7 и отозвать доступ к его инструментам в «Потоке»?</span>
      <Button disabled={disabled} onClick={() => { confirm(false); onAction('signOut') }}>Выйти</Button>
      <Button onClick={() => confirm(false)}>Отмена</Button>
    </div> : <div className="preference-actions">
      <Button variant="tonal" disabled={disabled} onClick={() => onAction('signIn')}>Войти в Context7</Button>
      <Button variant="text" disabled={disabled} onClick={() => confirm(true)}>Выйти из Context7</Button>
    </div>}
    {notice && ('error' in notice ? <p role="alert">{notice.error}</p> :
      notice.revision === card.revision && notice.digest === card.digest && <p role="status">{notice.message}</p>)}
  </>
}

function ServerPanel({ generation, live = false }: { generation: number; live?: boolean }) {
  const [result, set] = useState<ServerDirectory>()
  const [error, fail] = useState('')
  const [busy, wait] = useState(false)
  const [retry, reload] = useState(0)
  const marker = useRef(0)
  const mounted = useRef(false)
  const acting = useRef(false)
  const [signingIn, setSigningIn] = useState(false)
  const [notice, notify] = useState<AuthNotice>()
  const [progress, show] = useState('')
  useEffect(() => {
    const api = window.flow
    if (!api) return
    mounted.current = true
    const refresh = () => {
      const ticket = ++marker.current
      void api.mcp.list({ generation }).then(next => {
        if (ticket === marker.current) set(next)
      }, () => { if (ticket === marker.current) { set(undefined); fail('Не удалось прочитать источники.') } })
    }
    const stop = api.on('mcp.changed', refresh)
    refresh()
    return () => { mounted.current = false; marker.current++; stop() }
  }, [generation, retry])
  async function authenticate({ path, digest, revision, oauth }: ServerCard, action: AuthAction) {
    const api = window.flow
    if (!api || !live || oauth !== 'context7' || path !== 'mcp/context7.toml' || acting.current) return
    acting.current = true
    const ticket = ++marker.current
    wait(true)
    fail('')
    const login = action === 'signIn'
    setSigningIn(login)
    notify({ digest, revision, message: login ? 'Завершите вход в браузере в течение 5 минут.' : 'Удаляем сохранённый вход…' })
    try {
      const directory = await api.mcp.authenticate({ generation, path, digest, revision, action })
      if (!mounted.current) return
      // mcp.changed can deliver the new revision before the IPC call returns.
      if (ticket === marker.current) set(directory)
      const next = directory.items.find(item => item.path === path && item.oauth === 'context7')
      notify(next && { digest: next.digest, revision: next.revision, message: login ?
        'Вход в Context7 выполнен. Запросите список инструментов.' : 'Сохранённый вход в Context7 удалён. Для чтения войдите снова.' })
    } catch {
      if (!mounted.current) return
      // The vault can fail after the previous permission has already been revoked.
      notify({ error: login ?
        'Не удалось войти в Context7. Повторите вход в браузере.' : 'Не удалось удалить сохранённый вход в Context7.' })
      reload(n => n + 1)
    } finally {
      acting.current = false
      if (mounted.current) setSigningIn(false)
      if (mounted.current) wait(false)
    }
  }
  async function decide(cards: ServerCard[], action: ServerDecision['action']) {
    const api = window.flow
    // Login may be waiting in a browser. Revocation must still take effect immediately.
    if (api && signingIn && action === 'revoke' && cards.length === 1) {
      const { path, digest, revision } = cards[0]!
      try { await api.mcp.review({ generation, path, digest, revision, action }) }
      catch { if (mounted.current) fail('Не удалось отозвать доступ. Проверьте текущую версию.') }
      return
    }
    if (!api || acting.current) return
    acting.current = true
    wait(true)
    fail('')
    if (cards.some(card => card.oauth === 'context7')) notify(undefined)
    const failures: string[] = []
    // Bind every click to exactly what was displayed. A changed source cannot
    // be silently substituted by a refresh halfway through a batch.
    for (const [index, card] of cards.entries()) {
      if (!mounted.current) break
      const { path, digest, revision } = card
      const request = ++marker.current
      show(card.server.name + ' · ' + (index + 1) + ' из ' + cards.length)
      try {
        const value = await api.mcp.review({ generation, path, digest, revision, action })
        if (request === marker.current) set(value)
      } catch { failures.push(card.server.name) }
    }
    if (failures.length) {
      fail('Не удалось завершить проверку для ' + failures.join(', ') + '. Проверьте подключение, авторизацию и версию файла.')
      reload(n => n + 1)
    }
    show('')
    acting.current = false
    wait(false)
  }
  if (live && !result && error) return <p role="alert">{error}</p>
  const group = (status: ServerCard['status']) => result?.items.filter(row => row.status === status) ?? []
  const unknown = group('unknown')
  const pending = group('pending')
  return <section className="repository-list" aria-label="Внешние MCP-серверы">
    <h3>{live ? 'Доступ к MCP только для чтения' : 'Внешние серверы'}</h3>
    {live ? <>
      <p>Сначала запросите списки инструментов у выбранных серверов. Для локальных программ это запустит проверенную команду.
        Для подключений через LiteLLM ключ из OpenCode сохранится в Связке ключей отдельно для каждого адреса.</p>
      <p>После подтверждения откройте новый личный чат, «Чат с MCP» без памяти или запустите обычный шаг агента в опубликованном процессе.
        Закрытые процессы, включая сбор почты, сохраняют свои ограничения.</p>
      {result && <p role="status">Подтверждено {group('approved').length} из {result.items.length} · Ожидают решения {pending.length}</p>}
      <div className="preference-actions">
        {!!unknown.length && <Button disabled={busy} onClick={() => void decide(unknown, 'discover')}>Запросить все списки ({unknown.length})</Button>}
        {!!pending.length && <Button variant="primary" disabled={busy} onClick={() => void decide(pending, 'approve')}>Подтвердить чтение ({pending.length})</Button>}
      </div>
      {progress && <p role="status">Проверяем {progress}</p>}
    </> : <p>Источник — папка <code>mcp/</code>. В учебном профиле доступны только локальные примеры.</p>}
    {error && <p role="alert">{error} <Button onClick={() => { fail(''); reload(n => n + 1) }}>Повторить</Button></p>}
    {result && !result.errors.length && !result.items.length && <p className="preference-note">Добавьте TOML-файл, чтобы сверить параметры до запуска.</p>}
    {result?.errors.map((issue, i) => <p role="alert" key={issue.path + i}>
      <code>{issue.path}</code> · строка {issue.line}. {issue.message}
      {issue.retained && ' Сохранён отпечаток последней корректной версии. Исправьте файл, чтобы продолжить.'}
    </p>)}
    {result?.items.map(item => {
      const { server, status } = item
      return <article className="preference-note" key={item.path + item.revision} aria-label={'Сервер ' + server.name}>
        <div className="preference-actions"><h3>{server.name}</h3><Chip>{statuses[status]}</Chip></div>
        <p>{origins[server.origin.kind]} {'key' in server.origin && server.origin.key} · <code>{item.path}</code> · Версия {item.revision}</p>
        <p>{server.transport === 'https' || (live && server.name === 'grafana') ? 'Адрес' : 'Команда'} · <code>{[server.target, ...server.args].join(' ')}</code></p>
        {live && server.transport === 'stdio' && <p>{localAccess[server.name]}</p>}
        <Context7Actions live={live} card={item} busy={busy} notice={notice} onAction={action => void authenticate(item, action)} />
        {server.credentials && <p>Ссылка на секрет · <code>{server.credentials}</code></p>}
        {server.environment.map(row => <p key={row.name}><code>{row.name}</code> · <code>{row.ref}</code></p>)}
        {server.scripts.map(row => <details key={row.path}><summary>Скрипт · {row.path}</summary><code>{row.digest}</code></details>)}
        <p>Роли · {server.roles.map(role => serverRoles[role]).join(', ') || 'Не выданы'}</p>
        <p>Инструменты · {item.tools.join(', ') || 'Список отсутствует'}</p>
        {!!server.ask.length && <p>С подтверждением · {server.ask.join(', ')}</p>}
        {!!server.disabled.length && <p>Заблокированы · {server.disabled.join(', ')}</p>}
        {!!server.projects.length && <p>Проекты · {server.projects.join(', ')}</p>}
        {!!server.workflows.length && <p>Процессы · {server.workflows.join(', ')}</p>}
        <details><summary>Отпечаток версии</summary><code>{item.digest}</code></details>
        {status === 'approved' && <p>Новые разрешения появятся в новом треде. Отзыв действует сразу.
          {!live && 'Изменить доступ можно в разделе «Настройки → Права и безопасность».'}</p>}
        {status === 'unknown' && <p>Разрешите один изолированный запрос списка. После него отдельно проверьте инструменты.</p>}
        <div>
          {status === 'approved' ? <Button disabled={busy && !signingIn} onClick={() => void decide([item], 'revoke')}>Отозвать доступ</Button> :
            status === 'unknown' || (live && status === 'revoked') ? <Button variant="tonal" disabled={busy} onClick={() => void decide([item], 'discover')}>Запросить список</Button> :
            (status === 'pending' || status === 'revoked') &&
              <Button variant="primary" disabled={busy} onClick={() => void decide([item], 'approve')}>Подтвердить версию</Button>}
        </div>
      </article>
    })}
  </section>
}

type ImportSource = {
  on(event: 'mcp.changed', refresh: () => void): () => void
  mcp: Pick<FlowApi['mcp'], 'imports'>
}

export function observeImports(api: ImportSource, generation: number, publish: (result: ServerImports | 'error') => void) {
  let latest = 0
  function refresh() {
    const request = ++latest
    void api.mcp.imports({ generation }).then(
      result => { if (request === latest) publish(result) },
      () => { if (request === latest) publish('error') },
    )
  }
  const stop = api.on('mcp.changed', refresh)
  refresh()
  return () => { latest++; stop() }
}

export function ImportedServers({ items, errors }: ServerImports) {
  const enabled = items.filter(item => item.enabled)
  const locked = enabled.filter(item => item.kind !== 'desktop' && item.secretRequired)
  return <>
    {items.length > 0 && <p role="status">Всего {items.length} · Включено в файлах {enabled.length} · Нужен секрет для {locked.length}</p>}
    {errors.map((issue, i) => <p role="alert" key={issue.path + i}>
      <code>{issue.path}</code> · строка {issue.line}. {issue.message}
    </p>)}
    {!items.length && !errors.length && <p className="preference-note">Нет импортированных серверов.</p>}
    {items.length > 0 && <div className="settings-policies" role="list" aria-label="Серверы из Codex">
      {items.map(item => <div key={item.path + ':' + item.name} className="preference-row" role="listitem">
        <span title={item.path}>{item.name}
          <small>{item.enabled ? 'Включён в файле' : 'Выключен в файле'} · <code>{item.target}</code></small>
        </span>
        <div><Chip>{!item.enabled ? 'Выключен' : item.kind === 'desktop' ? 'Только в приложении Codex' :
          item.secretRequired ? 'Нужен секрет' : 'Настройки загружены'}</Chip></div>
      </div>)}
    </div>}
  </>
}

function ImportPanel({ generation }: { generation: number }) {
  const [result, set] = useState<ServerImports | 'error'>()
  const [attempt, retry] = useState(0)
  useEffect(() => {
    if (window.flow) return observeImports(window.flow, generation, set)
  }, [generation, attempt])
  return <section className="repository-list" aria-label="MCP-серверы из Codex">
    <h3>MCP-серверы из Codex</h3>
    <p className="preference-caption">Здесь перечислены файлы из <code>mcp/</code>. Права подтверждаются отдельно. Отключённые серверы, частные каналы Codex и установка программ через npx не поддерживаются.</p>
    {!result ? <p role="status">Загружаем настройки серверов…</p> : result === 'error' ?
      <p role="alert">Не удалось прочитать настройки серверов. <Button onClick={() => { set(undefined); retry(n => n + 1) }}>Повторить</Button></p> :
      <ImportedServers {...result} />}
  </section>
}

export function McpServers({ live }: { live: boolean }) {
  const generation = useOwnerGeneration()
  if (generation === undefined) return null
  return <div key={generation}>
    <ServerPanel generation={generation} live={live} />
    {live && <details open><summary>Все настройки из Codex</summary><ImportPanel generation={generation} /></details>}
  </div>
}
