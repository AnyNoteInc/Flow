import type { SettingsGroup, ToolRole } from '@flow/shared'
import { Bot, Brain, Database, Download, Eye, Monitor, Palette, Puzzle, ShieldCheck, Sparkle } from './icons'

// S8-05, S8-14: saved settings, exports and the team stand still use these groups. They have no section.
export type SettingsSection = Exclude<SettingsGroup, 'connectors' | 'repos' | 'packages' | 'workflows'>
type Section = { id: SettingsSection; title: string; icon: typeof Palette; terms: string }
export const sections: Section[] = [
  { id: 'general', title: 'Общие', icon: Palette,
    terms: 'язык тема оформление светлая тёмная системная меню интерфейс компактный горячие клавиши сочетания переход уведомления автозапуск трей' },
  { id: 'codex', title: 'Codex и модели', icon: Bot,
    terms: 'chatgpt api ключ вход ограниченный режим параллельно количество слотов n8n усилие рассуждения лимит роль' },
  { id: 'computerUse', title: 'Computer use', icon: Monitor,
    terms: 'экран запись браузер профиль разрешения доступ приложения плагин сохранённые входы cookie сайты выйти' },
  { id: 'memory', title: 'Память', icon: Brain,
    terms: 'чат запоминать лимиты codex порог запас внешние инструменты папка сброс процессы заметки контекст уборка расписание' },
  { id: 'watches', title: 'Наблюдения', icon: Eye,
    terms: 'следить лимит опрос проверка смысла интервал уведомления длительность срок наблюдения' },
  { id: 'permissions', title: 'Права и безопасность', icon: ShieldCheck,
    terms: 'доступ инструменты запретить спросить разрешить отзыв доступа' },
  { id: 'data', title: 'Данные и журналы', icon: Database,
    terms: 'уровень подробность срок хранение архив очистка сброс состояние резервная копия экспорт папка workspace' },
  { id: 'updates', title: 'Обновления', icon: Download,
    terms: 'канал стабильный пилот версия n8n codex node' },
]
/** S8-14: these two are shown on their own page of «Расширения» and not in the settings a second time. */
const apart: Section[] = [
  { id: 'agents', title: 'Агенты и скиллы', icon: Sparkle,
    terms: 'роли разработчик аналитик ревьюер инструкции профили навыки skills' },
  { id: 'mcp', title: 'MCP-серверы', icon: Puzzle,
    terms: 'шлюз допуск права инструменты вызов доверие подключить' },
]
export const standalone = (id: SettingsSection) => apart.find(item => item.id === id)
export const sectionId = (value: string | null) => sections.find(item => item.id === value)?.id
export const roleNames = { analyst: 'Аналитик', developer: 'Разработчик', reviewer: 'Ревьюер' }
export const callerNames: Record<ToolRole, string> = { chat: 'Чат', assistant: 'Помощник процесса', ...roleNames }
export function groupsFor(query: string) {
  const normalize = (text: string) => text.toLowerCase().replaceAll('ё', 'е')
  const terms = normalize(query.trim()).split(/\s+/)
  return sections.filter(item => {
    const text = normalize(item.title + ' ' + item.terms)
    return terms.every(term => text.includes(term))
  }).sort((a, b) => {
    const rank = (item: Section) => normalize(item.title + ' ' + item.terms).indexOf(terms[0]!)
    return rank(a) - rank(b)
  })
}
