import type { FlowApi, OverviewEntry, QueueOverview } from '@flow/shared'

export const runLink = (entry: OverviewEntry) => '#/processes?run=' + entry.id
export const sourceLabels = {
  manual: 'Вручную', chat: 'Чат', watch: 'Наблюдение', schedule: 'Расписание',
  mattermost: 'Mattermost', mail: 'Почта', telegram: 'Telegram',
  sentry: 'Sentry', jira: 'Jira', gitlab: 'GitLab',
}
export const phases = { running: 'В работе', waiting: 'Ждёт решения', reply: 'Ждёт ответа', queued: 'В очереди' }
export const clockTime = (time: number) => new Date(time).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
export function elapsed(ms: number) {
  if (ms < 1000) return '< 1 с'
  if (ms < 60_000) return Math.floor(ms / 1000) + ' с'
  if (ms < 3_600_000) return Math.floor(ms / 60_000) + ' мин'
  return Math.floor(ms / 3_600_000) + ' ч ' + Math.floor(ms / 60_000 % 60) + ' мин'
}

// Read one coherent snapshot after a burst of run/step notifications.
// A notification during the request supersedes the in-flight result.
export function observeQueue(api: Pick<FlowApi, 'runs' | 'on'>, show: (data: QueueOverview) => void, fail: () => void) {
  let active = true
  let pending = false
  let dirty = false
  async function read() {
    if (!active) return
    dirty = true
    if (pending) return
    pending = true
    try {
      while (active && dirty) {
        dirty = false
        try {
          const data = await api.runs.overview()
          if (active && !dirty) show(data)
        } catch { if (active && !dirty) fail() }
      }
    } finally { pending = false }
  }
  const refresh = () => { void read() }
  const remove = (['runs.changed', 'run.step', 'runs.capacity', 'agent.screen', 'inbox.changed', 'engine.changed'] as const)
    .map(event => api.on(event, refresh))
  const interval = setInterval(refresh, 15_000)
  refresh()
  return () => { active = false; clearInterval(interval); remove.forEach(stop => stop()) }
}
