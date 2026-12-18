import { useEffect, useRef, useState } from 'react'
import { Button, Chip } from '@flow/design-system'
import type { ServerCard, ServerDecision, ServerDirectory } from '@flow/shared'
import { useOwnerGeneration } from './owner'
import { roleNames } from './setting-groups'

const statuses = { unknown: 'Нужен список', pending: 'Не подтверждён', approved: 'Подтверждён', revoked: 'Доступ отозван',
  unsupported: 'Недоступен в учебном профиле', offline: 'Шлюз недоступен' }
export const serverRoles = { ...roleNames, chat: 'Чат', assistant: 'Помощник процесса' }
const origins = { user: 'Ваш файл', 'built-in': 'Встроенный', team: 'Набор команды', repo: 'Репозиторий' }

function ServerPanel({ generation }: { generation: number }) {
  const [result, set] = useState<ServerDirectory>()
  const [error, fail] = useState('')
  const [busy, wait] = useState(false)
  const [retry, reload] = useState(0)
  const marker = useRef(0)
  useEffect(() => {
    const api = window.flow
    if (!api) return
    const refresh = () => {
      const ticket = ++marker.current
      void api.mcp.list({ generation }).then(next => {
        if (ticket === marker.current) set(next)
      }, () => { if (ticket === marker.current) { set(undefined); fail('Не удалось прочитать источники.') } })
    }
    const stop = api.on('mcp.changed', refresh)
    refresh()
    return () => { marker.current++; stop() }
  }, [generation, retry])
  async function decide({ path, digest, revision }: ServerCard, action: ServerDecision['action']) {
    if (!window.flow || busy) return
    wait(true)
    fail('')
    const request = ++marker.current
    try {
      const value = await window.flow.mcp.review({ generation, path, digest, revision, action })
      if (request === marker.current) set(value)
    } catch { fail('Проверьте версию файла и доступность шлюза. Действие не подтверждено.'); reload(n => n + 1) }
    finally { wait(false) }
  }
  return <section className="repository-list" aria-label="Внешние MCP-серверы">
    <h3>Внешние серверы</h3>
    <p>Источник — папка <code>mcp/</code>. В учебном профиле доступны только локальные примеры.</p>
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
        <p>{server.transport === 'https' ? 'Адрес' : 'Команда'} · <code>{[server.target, ...server.args].join(' ')}</code></p>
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
          Изменить доступ можно в разделе «Настройки → Права и безопасность».</p>}
        {status === 'unknown' && <p>Разрешите один изолированный запрос списка. После него отдельно проверьте инструменты.</p>}
        <div>
          {status === 'approved' ? <Button disabled={busy} onClick={() => void decide(item, 'revoke')}>Отозвать доступ</Button> :
            status === 'unknown' ? <Button variant="tonal" disabled={busy} onClick={() => void decide(item, 'discover')}>Запросить список</Button> :
            (status === 'pending' || status === 'revoked') &&
              <Button variant="primary" disabled={busy} onClick={() => void decide(item, 'approve')}>Подтвердить версию</Button>}
        </div>
      </article>
    })}
  </section>
}

export function McpServers() {
  const generation = useOwnerGeneration()
  return generation !== undefined ? <ServerPanel key={generation} generation={generation} /> : null
}
