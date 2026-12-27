import { useEffect, useState } from 'react'
import type { ChatState, ObservationView, WatchCard, WatchProposalCard, WatchView } from '@flow/shared'

export const watchSources = { mattermost:'Mattermost', mail:'Почта', telegram:'Telegram', jira: 'Jira', gitlab: 'GitLab', sentry: 'Sentry' }
export const watchCreators = { user: 'Вы', agent: 'Codex', process: 'Процесс' }
export const watchLabels = {
  waiting: 'Ждёт', triggered: 'Сработало', expired: 'Истёк срок', cancelled: 'Снято',
  denied: 'Нет доступа', check: 'Проверка не удалась', unavailable: 'Нет связи',
}
export const actionLabels = {
  escalate:'Привлечь внимание',notify: 'Уведомить', suggest: 'Предложить действие', draft: 'Подготовить напоминание', run: 'Запросить запуск процесса',
}
export const watchDate = (date: string) => new Date(date).toLocaleString('ru-RU', {
  day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
})

type State = { generation?: number; items: WatchView[]; observations: ObservationView[]; cards: WatchCard[]; proposals: WatchProposalCard[]; loading?: boolean; failed?: boolean }
const empty: State = { items: [], observations: [], cards: [], proposals: [] }
export function useWatches() {
  const [state, set] = useState<State>({ ...empty, loading: true })
  const [retry, reload] = useState(0)
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let active = true
    let serial = 0
    let generation: number | undefined
    let received = false
    function refresh() {
      if (generation === undefined) return
      const request = ++serial
      const session = { generation }
      void Promise.all([api!.watches.list(session), api!.inbox.watches(session), api!.inbox.watchRequests(session)]).then(([all, cards, proposals]) => {
        if (active && request === serial) set({ generation, cards, proposals,
          items: all.filter((item): item is WatchView => !('subject' in item)), observations: all.filter((item): item is ObservationView => 'subject' in item) })
      }, () => { if (active && request === serial) set({ ...empty, generation, failed: true }) })
    }
    function change(chat: ChatState) {
      if (!active) return
      const next = chat.route ? chat.generation : undefined
      if (received && next === generation) return
      received = true
      generation = next
      serial++
      set({ ...empty, generation, loading: generation !== undefined })
      refresh()
    }
    const stop = [api.on('chat.changed', change), api.on('watches.changed', refresh)]
    void api.chat.state('main').then(chat => { if (!received) change(chat) }, () => {
      if (active && !received) set({ ...empty, failed: true })
    })
    return () => { active = false; serial++; stop.forEach(fn => fn()) }
  }, [retry])
  return { ...state, retry: () => reload(value => value + 1) }
}
export type WatchData = ReturnType<typeof useWatches>
