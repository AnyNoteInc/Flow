import { useEffect, useState } from 'react'
import { Button } from '@flow/design-system'
import { internalTool, type ConfigReport, type FileArea, type FlowApi, type SettingsGroup } from '@flow/shared'
import { Download, FolderOpen } from './icons'
import { directories } from './setting-groups'

export function FileSources({ group, api }: { group: SettingsGroup; api: FlowApi }) {
  const [report, set] = useState<ConfigReport>()
  const [error, fail] = useState(false)
  useEffect(() => {
    let fresh = true
    const close = api.on('config.changed', next => { fresh = false; set(next); fail(false) })
    api.config.report().then(next => { if (fresh) set(next) }, () => { if (fresh) fail(true) })
    return () => { fresh = false; close() }
  }, [api])
  const areas = directories[group] ?? []
  const match = (path: string) => (path === 'AGENTS.md' && group === 'agents') || areas.some(name => path.startsWith(name + '/'))
  if (error) return <p role="alert">Не удалось прочитать список файлов.</p>
  if (!report) return <p role="status">Получаем список файлов…</p>
  const rows = [
    ...report.loaded.filter(match).map(name => [name, 'Загружен']),
    ...report.pending.filter(match).map(name => [name, 'Не подтверждён']),
    ...report.errors.filter(item => match(item.path)).map(item => [item.path, item.message]),
  ]
  return <>
    <h3>Источники в папке «Потока»</h3>
    {rows.length ? <ul className="settings-files">{rows.map(([name, state]) =>
      <li key={name + ' ' + state}><code>{name}</code><span>{state}</span></li>)}</ul> :
      <p className="preference-caption">В этой группе пока нет пользовательских файлов.</p>}
    {group !== 'workflows' && <p className="preference-caption">Добавление и подтверждение новых {group === 'agents'
      ? 'профилей и скиллов' : group === 'packages' ? 'наборов команды' : 'внешних серверов'} запланировано на этап 3.</p>}
  </>
}

export function GroupActions({ group, api }: { group: SettingsGroup; api: FlowApi }) {
  const [path, saved] = useState('')
  const [error, fail] = useState(false)
  const [busy, pending] = useState(false)
  async function run(area?: FileArea) {
    if (busy) return
    fail(false)
    pending(true)
    try {
      if (area) await api.config.openArea(area)
      else saved(await api.settings.exportGroup(group))
    } catch { fail(true) } finally { pending(false) }
  }
  const exportable = !['packages', 'computerUse', 'watches', 'connectors', 'repos'].includes(group)
  const areas = directories[group] ?? []
  if (!areas.length && !exportable) return null
  return <div className="settings-tools">
    <div className="preference-actions">
      {areas.map(area => <Button key={area} variant="text" disabled={busy} onClick={() => void run(area)}>
        <FolderOpen size={18} />Открыть в папке · {area}/</Button>)}
      {exportable && <Button variant="text" disabled={busy} onClick={() => void run()}>
        <Download size={18} />Экспорт группы</Button>}
    </div>
    {path && <p role="status">Экспорт сохранён · <code>{path}</code>
      <Button variant="text" disabled={busy} onClick={() => void run('exports')}>Открыть папку экспорта</Button></p>}
    {error && <p role="alert">Операция недоступна. Проверьте доступ к папке «Потока».</p>}
  </div>
}

export function GroupLinks({ group }: { group: SettingsGroup }) {
  switch (group) {
    case 'codex': return <a href="#/processes">Перейти к процессам</a>
    case 'agents': return <a href="#/processes">Выбрать роль в схеме процесса</a>
    case 'computerUse': return <><p>Для проверки доступно отдельное учебное окно. Рабочий стол исключён.</p>
      <a href="#/browser">Проверить готовность и разрешения</a></>
    case 'repos': return <><p>Вопросы по billing-api используют только подготовленные файлы. Доступ к настоящим репозиториям появится на этапе 3.</p>
      <a href="#/chat">Задать вопрос в чате</a></>
    case 'workflows': return <><p>Условия запуска и правила поступления во «Входящие» задаются в процессах. Изменения расписания требуют одобрения.</p>
      <div className="preference-actions"><a href="#/processes">Процессы и правила</a><a href="#/schedule">Расписание</a>
        <a href="#/chat">Маршрут чата</a><a href="#/inbox">Входящие</a></div></>
    case 'mcp': return <p>Встроенных инструментов — {internalTool.options.length}. Все вызовы проходят через шлюз «Потока».</p>
    case 'permissions': return <><p>Публикация процесса, работа в чужом приложении и отправка сообщений требуют вашего решения.</p>
      <a href="#/inbox">Перейти во «Входящие»</a></>
    case 'data': return <a href="#/logs">Открыть журналы</a>
    case 'connectors': return <><p>Используются тестовые события Sentry, Jira и GitLab. Почта, Mattermost и Telegram запланированы на этап 4.</p>
      <a href="#/connections">Открыть подключения</a></>
    case 'watches': return <a href="#/watches">Открыть наблюдения</a>
    default: return null
  }
}
