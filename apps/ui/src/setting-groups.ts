import type { FileArea, SettingsGroup } from '@flow/shared'
import { Bot, Brain, Database, Download, Eye, FolderOpen, GitBranch, Hub, Monitor, Palette, Plug, Puzzle, ShieldCheck, Sparkle, Spline } from './icons'

// The deployment section has no settings group: its state lives in the core and the OS keychain.
export type SettingsSection = SettingsGroup | 'deployment'
type Section = { id: SettingsSection; title: string; icon: typeof Palette; terms: string; source: string }
export const sections: Section[] = [
  { id: 'general', title: 'Общие', icon: Palette, source: 'flow.db · settings',
    terms: 'язык тема оформление светлая тёмная системная меню интерфейс компактный горячие клавиши сочетания переход уведомления автозапуск трей' },
  { id: 'codex', title: 'Codex и модели', icon: Bot, source: 'flow.db · settings',
    terms: 'chatgpt api ключ вход ограниченный режим параллельно количество слотов n8n усилие рассуждения лимит роль' },
  { id: 'computerUse', title: 'Computer use', icon: Monitor, source: 'flow.db · permissions',
    terms: 'экран запись браузер профиль разрешения доступ приложения плагин сохранённые входы cookie сайты выйти' },
  { id: 'agents', title: 'Агенты и скиллы', icon: Sparkle, source: 'agents/ · skills/ · AGENTS.md',
    terms: 'роли разработчик аналитик ревьюер инструкции профили навыки skills' },
  { id: 'memory', title: 'Память', icon: Brain, source: 'flow.db · settings',
    terms: 'чат запоминать лимиты codex порог запас внешние инструменты папка сброс процессы бюджет контекст автоматическое принятие фактов уборка расписание' },
  { id: 'mcp', title: 'MCP-серверы', icon: Puzzle, source: 'mcp/ · flow.db',
    terms: 'шлюз допуск права инструменты вызов доверие подключить' },
  { id: 'connectors', title: 'Подключения', icon: Plug, source: 'flow.db · connectors',
    terms: 'sentry jira gitlab confluence почта telegram mattermost опрос интервал секрет токен' },
  { id: 'repos', title: 'Репозитории', icon: GitBranch, source: 'flow.db · repos',
    terms: 'код проект периметр ветка git billing-api файлы' },
  { id: 'workflows', title: 'Процессы и правила', icon: Spline, source: 'workflows/ · flow.db',
    terms: 'маршрут чат события входящие триггеры cron расписание задачи' },
  { id: 'watches', title: 'Наблюдения', icon: Eye, source: 'flow.db · settings',
    terms: 'следить лимит опрос проверка смысла интервал уведомления длительность срок наблюдения' },
  { id: 'permissions', title: 'Права и безопасность', icon: ShieldCheck, source: 'flow.db · permissions',
    terms: 'доступ инструменты домены запретить спросить разрешить отзыв доступа периметр данных' },
  { id: 'packages', title: 'Наборы команды', icon: FolderOpen, source: 'packages/ · flow.db',
    terms: 'пакеты доверие установка git импорт' },
  { id: 'data', title: 'Данные и журналы', icon: Database, source: 'flow.db · settings',
    terms: 'уровень подробность срок хранение архив очистка сброс состояние резервная копия экспорт папка workspace' },
  { id: 'deployment', title: 'Режим развёртывания', icon: Hub, source: 'flow.db · settings · хранилище ключей ОС',
    terms: 'команда соло сервер адрес код приглашения устройство подключение стенд сертификат' },
  { id: 'updates', title: 'Обновления', icon: Download, source: 'flow.db · versions.json',
    terms: 'канал стабильный пилот версия n8n codex node' },
]
export const sectionId = (value: string | null) => sections.find(item => item.id === value)?.id
export const directories: Partial<Record<SettingsGroup, FileArea[]>> = {
  agents: ['agents', 'skills'], mcp: ['mcp'], packages: ['packages'], workflows: ['workflows'],
}
export const roleNames = { analyst: 'Аналитик', developer: 'Разработчик', reviewer: 'Ревьюер' }
export const serverRoles = { ...roleNames, chat: 'Чат', assistant: 'Помощник процесса' }
export function groupsFor(query: string) {
  const normalize = (text: string) => text.toLowerCase().replaceAll('ё', 'е')
  const terms = normalize(query.trim()).split(/\s+/)
  return sections.filter(item => {
    const text = normalize([item.title, item.terms, item.source].join(' '))
    return terms.every(term => text.includes(term))
  }).sort((a, b) => {
    const rank = (item: Section) => normalize(item.title + ' ' + item.terms + ' ' + item.source).indexOf(terms[0]!)
    return rank(a) - rank(b)
  })
}
