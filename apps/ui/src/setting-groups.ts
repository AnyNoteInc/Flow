import type { FileArea, SettingsGroup, ToolRole } from '@flow/shared'
import { Bot, Brain, Database, Download, Eye, Monitor, Palette, Puzzle, ShieldCheck, Sparkle, Spline } from './icons'

// S8-05: saved settings, exports and the team stand still use these three groups. They have no section.
export type SettingsSection = Exclude<SettingsGroup, 'connectors' | 'repos' | 'packages'>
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
  { id: 'workflows', title: 'Процессы и правила', icon: Spline, source: 'workflows/ · flow.db',
    terms: 'маршрут чат события входящие триггеры cron расписание задачи' },
  { id: 'watches', title: 'Наблюдения', icon: Eye, source: 'flow.db · settings',
    terms: 'следить лимит опрос проверка смысла интервал уведомления длительность срок наблюдения' },
  { id: 'permissions', title: 'Права и безопасность', icon: ShieldCheck, source: 'flow.db · permissions',
    terms: 'доступ инструменты запретить спросить разрешить отзыв доступа' },
  { id: 'data', title: 'Данные и журналы', icon: Database, source: 'flow.db · settings',
    terms: 'уровень подробность срок хранение архив очистка сброс состояние резервная копия экспорт папка workspace' },
  { id: 'updates', title: 'Обновления', icon: Download, source: 'flow.db · versions.json',
    terms: 'канал стабильный пилот версия n8n codex node' },
]
export const sectionId = (value: string | null) => sections.find(item => item.id === value)?.id
export const directories: Partial<Record<SettingsSection, FileArea[]>> = {
  agents: ['agents', 'skills'], mcp: ['mcp'], workflows: ['workflows'],
}
export const roleNames = { analyst: 'Аналитик', developer: 'Разработчик', reviewer: 'Ревьюер' }
export const callerNames: Record<ToolRole, string> = { chat: 'Чат', assistant: 'Помощник процесса', ...roleNames }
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
