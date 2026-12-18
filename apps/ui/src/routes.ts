import {
  Activity, Brain, CalendarDays, Compass, Eye, GitBranch, House, Inbox, Logs,
  MessageSquare, MessagesSquare, Plug, Settings, Sparkle, Spline,
} from './icons'

export const inbox = { id: 'inbox', label: 'Входящие', icon: Inbox } as const
export const inboxHistory = { id: 'inbox/history', label: 'История решений', icon: Logs } as const
export const messages = { id: 'inbox/messages', label: 'Сообщения', icon: MessagesSquare } as const
export const settings = { id: 'settings', label: 'Настройки', icon: Settings } as const

export const groups = [
  [
    { id: 'overview', label: 'Обзор', icon: House },
    inbox,
    { id: 'processes', label: 'Процессы', icon: Spline },
    { id: 'chat', label: 'Чат', icon: MessageSquare },
    { id: 'schedule', label: 'Расписание', icon: CalendarDays },
    { id: 'browser', label: 'Браузер', icon: Compass },
    { id: 'watches', label: 'Наблюдения', icon: Eye },
    { id: 'activity', label: 'Активность', icon: Activity },
    { id: 'logs', label: 'Журналы', icon: Logs },
  ],
  [
    { id: 'repos', label: 'Репозитории', icon: GitBranch },
    { id: 'agents', label: 'Агенты', icon: Sparkle },
    { id: 'memory', label: 'Память', icon: Brain },
    { id: 'connections', label: 'Подключения', icon: Plug },
  ],
] as const

export const routes = [...groups.flat(), settings, messages, inboxHistory]
export type Route = (typeof routes)[number]

export function resolveRoute(hash: string): Route {
  return routes.find(route => hash.split('?')[0] === `#/${route.id}`) ?? inbox
}

export function workflowLink(id: string, run?: string) {
  return '#/processes?workflow=' + encodeURIComponent(id) + (run ? '&run=' + encodeURIComponent(run) : '')
}
