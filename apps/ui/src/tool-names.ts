import type { InternalTool } from '@flow/shared'

// S8-13: what the tools of «Поток» do, in the words of a person. A new tool does not compile without its line here.
const names: Record<InternalTool, string> = {
  workflow_list: 'Смотреть список процессов', workflow_get: 'Читать схему процесса', workflow_history: 'Смотреть версии процесса',
  workflow_diff: 'Сравнивать версии', node_search: 'Искать блоки для схемы', node_describe: 'Читать описание блока',
  workflow_create: 'Создавать черновики', workflow_update: 'Менять черновики', workflow_validate: 'Проверять схему',
  workflow_restore: 'Возвращать прошлую версию', workflow_test: 'Запускать проверку процесса', workflow_triggers: 'Менять условия запуска',
  workflow_publish: 'Публиковать процесс', workflow_unpublish: 'Снимать с публикации', workflow_archive: 'Убирать в архив',
  execution_list: 'Смотреть список прогонов', execution_get: 'Читать итог прогона', execution_logs: 'Читать журнал прогона',
  workflow_run: 'Запускать процесс', execution_stop: 'Останавливать прогон', execution_retry: 'Повторять прогон',
  memory_search: 'Искать в заметках', memory_list: 'Смотреть список заметок', memory_get: 'Читать заметку', memory_save: 'Сохранять заметки', memory_propose: 'Предлагать заметку',
  watch_list: 'Смотреть наблюдения', watch_get: 'Читать одно наблюдение', watch_create: 'Создавать наблюдения',
  watch_update: 'Менять наблюдения', watch_cancel: 'Прекращать наблюдения',
  metrics_dashboards: 'Находить панели Grafana', metrics_query: 'Читать метрики', logs_search: 'Искать в журналах сервисов',
  traces_search: 'Искать трассировки', trace_get: 'Читать трассировку',
  browser_tabs: 'Смотреть открытые вкладки', browser_open: 'Открывать страницы', browser_read: 'Читать страницу', browser_screenshot: 'Делать снимок страницы',
  browser_wait: 'Ждать загрузки', browser_click: 'Нажимать на странице', browser_type: 'Вводить текст', browser_select: 'Выбирать из списка',
  browser_submit: 'Отправлять форму', browser_signin: 'Просить вас войти на сайт', browser_login: 'Входить сохранённым паролем',
  confirm_action: 'Просить подтвердить действие',
}
const areas: { title: string; has: (name: InternalTool) => boolean }[] = [
  { title: 'Процессы', has: name => /^(workflow|node)_/.test(name) && name !== 'workflow_run' },
  { title: 'Прогоны', has: name => name.startsWith('execution_') || name === 'workflow_run' },
  { title: 'Память', has: name => name.startsWith('memory_') },
  { title: 'Наблюдения', has: name => name.startsWith('watch_') },
  { title: 'Метрики и журналы', has: name => /^(metrics|logs|traces?)_/.test(name) },
  { title: 'Браузер', has: name => name.startsWith('browser_') },
  { title: 'Программы на Mac', has: name => name === 'confirm_action' },
]
export const toolName = (name: InternalTool) => names[name]
const order = Object.keys(names)
/** The rows of the areas that have any, in the order of this file. */
export const byArea = <T extends { name: InternalTool }>(rows: readonly T[]) => areas.map(({ title, has }) => ({ title,
  rows: rows.filter(row => has(row.name)).sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name)) })).filter(area => area.rows.length)
