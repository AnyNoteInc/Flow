import { Activity, Brain, CalendarDays, Eye, GitBranch, Inbox, Logs, MessageSquare, MessagesSquare, Plug, Puzzle, Settings, Sparkle, Spline, type MaterialIcon } from './icons'

export type Route = {
  id: string
  label: string
  icon: MaterialIcon
  /** The section in the menu, for a tab inside it. */
  parent?: Route
  /** What people also call it, for the quick jump. */
  terms?: string
}

export const inbox: Route = { id: 'inbox', label: 'Входящие', icon: Inbox }
// S8-05: the section was called «Обзор»; its address stays, saved links use it.
const chat: Route = { id: 'overview', label: 'Чат', icon: MessageSquare, terms: 'обзор сессии codex' }
export const inboxHistory: Route = { id: 'inbox/history', label: 'История решений', icon: Logs, parent: inbox }
export const drafts: Route = { id: 'inbox/drafts', label: 'Черновики', icon: MessagesSquare, parent: inbox }
const processes: Route = { id: 'processes', label: 'Процессы', icon: Spline }
const runs: Route = { id: 'processes/runs', label: 'Прогоны', icon: Activity, parent: processes, terms: 'очередь' }
const schedule: Route = { id: 'processes/schedule', label: 'Расписание', icon: CalendarDays, parent: processes }
const extensions: Route = { id: 'extensions', label: 'Расширения', icon: Puzzle, terms: 'агенты скиллы роли' }
const connections: Route = { id: 'extensions/connections', label: 'Codex', icon: Plug, parent: extensions, terms: 'подключения вход chatgpt computer use' }
const servers: Route = { id: 'extensions/mcp', label: 'MCP-серверы', icon: Puzzle, parent: extensions, terms: 'инструменты' }
const skills: Route = { id: 'extensions/skills', label: 'Скиллы', icon: Sparkle, parent: extensions, terms: 'навыки skills' }
export const settings: Route = { id: 'settings', label: 'Настройки', icon: Settings }

export const groups: Route[][] = [
  [inbox, chat, processes, { id: 'repos', label: 'Репозитории', icon: GitBranch }, extensions],
  [
    { id: 'watches', label: 'Наблюдения', icon: Eye },
    { id: 'memory', label: 'Память', icon: Brain },
    { id: 'activity', label: 'Активность', icon: Activity },
    { id: 'logs', label: 'Журналы', icon: Logs },
  ],
]

/** Tabs under the title of a section; the first one is the section itself. */
export const sectionTabs = new Map<Route, { route: Route; label: string }[]>([
  [processes, [processes, runs, schedule].map(route => ({ route, label: route.label }))],
  [extensions, [{ route: extensions, label: 'Агенты' }, ...[connections, servers, skills].map(route => ({ route, label: route.label }))]],
])

export const routes = [...groups.flat(), settings, runs, schedule, connections, servers, skills, drafts, inboxHistory]

// Sections of the earlier menu: links to them live in saved notes and in people's memory.
const moved: Record<string, Route> = { chat, browser: chat, schedule, agents: extensions, connections, 'inbox/messages': drafts }
// S8-05: settings sections that left the settings, and the routes their links lead to now.
const movedSections: Record<string, string> = { connectors: connections.id, connections: connections.id, repos: 'repos',
  agents: extensions.id, mcp: servers.id, workflows: processes.id }

export function resolveRoute(hash: string): Route {
  const [path = '', query] = hash.split('?')
  const section = path === '#/settings' && new URLSearchParams(query).get('group')
  const id = section && Object.hasOwn(movedSections, section) ? movedSections[section]! : path.replace(/^#\//, '')
  return routes.find(route => route.id === id) ?? (Object.hasOwn(moved, id) ? moved[id]! : inbox)
}

export function findRoutes(query: string) {
  const text = query.trim().toLowerCase()
  const named = routes.filter(route => route.label.toLowerCase().includes(text))
  return [...named, ...routes.filter(route => !named.includes(route) && route.terms?.includes(text))]
}

export function workflowLink(id: string, run?: string) {
  return '#/processes?workflow=' + encodeURIComponent(id) + (run ? '&run=' + encodeURIComponent(run) : '')
}
