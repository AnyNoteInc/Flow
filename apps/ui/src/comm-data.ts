import type { WatchData } from './watch-data'
import { useEffect, useState } from 'react'
import { needsReply, type RequestResult, type CommSchedule, type CommCandidate, type CommChannel, type CommList, type CommRow, type CommStatus } from '@flow/shared'

export const channelNames = { mattermost: 'Mattermost', mail: 'Почта', telegram: 'Telegram' } satisfies Record<CommChannel, string>
export const responseLabels = {
  analyzing: 'Идёт разбор', draft: 'Черновик готов', manual: 'Нужен ваш ответ', info: 'К сведению',
  review: 'Нужна повторная проверка', later: 'Отложено', queued: 'Одобрено', unknown: 'Доставка не подтверждена',
  sent: 'Доставлено в учебный канал', rejected: 'Ответ отклонён', failed: 'Канал отклонил ответ', removed: 'Сообщение удалено',
} satisfies Record<CommStatus, string>
export const commHref = (id: string) => '#/inbox/messages?item=' + encodeURIComponent(id)
type Snapshot = { schedule?: CommSchedule; generation?: number; accounts: RequestResult<'comms.accounts'>; candidates?: CommCandidate[]; list?: CommList; failed?: boolean }
const empty: Snapshot = { accounts: [] }
export function conversationCards(rows: CommRow[]) {
  return rows.filter(row => needsReply(row.status) || ['sent','rejected'].includes(row.status)).map(row => ({
    comm: row, id: row.id, createdAt: new Date(row.at).toISOString(), status: needsReply(row.status) ? 'pending' : 'closed',
  }))
}
// Inbox badges and history must include every page, even when the list is folded.
export async function readConversations(generation: number, list: NonNullable<Window['flow']>['comms']['list'], current: () => boolean) {
  const first = await list({ generation, limit: 6 })
  const all = new Map(first.rows.map(row => [row.id, row]))
  let before = first.next
  while (before && current()) {
    const page = await list({ generation, before, limit: 50 })
    if (page.next && !page.rows.length) throw new Error('Invalid cursor')
    for (const row of page.rows) {
      if (all.has(row.id)) throw new Error('Changed listing')
      all.set(row.id, row)
    }
    before = page.next
  }
  return { ...first, rows: [...all.values()], next: null }
}

/** Outside the test profile a reply goes to the real recipient. */
export const statusLabel = (status: CommStatus, live = false) => live && status === 'sent' ? 'Ответ отправлен' : live && status === 'failed' ? 'Ответ не отправлен' : responseLabels[status]
export function useCorrespondence(generation?: number,watches?:WatchData,live = false) {
  const [data, set] = useState<Snapshot>(empty)
  const [retry, reload] = useState(0)
  useEffect(() => {
    const api = window.flow
    if (!api || generation === undefined) { set(empty); return }
    let serial = 0
    const load = () => {
      const request = ++serial
      const session = { generation }
      void Promise.all([api.comms.accounts(session), readConversations(generation, api.comms.list, () => request === serial), api.comms.candidates(session), api.comms.rules(session)]).then(([accounts, list, candidates, schedule]) => {
        if (request === serial) set({ generation, accounts, list, candidates,schedule })
      }, () => {
        if (request === serial) set({ ...empty, generation, failed: true })
      })
    }
    const access = api.on('settings.accessChanged',load)
    const status = api.on('comms.status', load)
    const off = api.on('comms.changed', load)
    const runs = api.on('runs.changed', run => { if (run.workflowId === 'sentry-fix' && run.status === 'completed') load() })
    load()
    return () => { serial++; off(); runs(); access(); status() }
  }, [generation, retry])
  const snapshot = generation === data.generation ? data : empty
  const rows = snapshot.list?.rows ?? []
  const runScope=JSON.stringify([generation,snapshot.accounts.filter(a=>a.enabled)
    .map(a=>[a.channel,a.connection,a.revision,a.issue==='storage'])])
  return { ...snapshot,live,watches,runScope,rows, cards: conversationCards(rows), reload: () => reload(x => x + 1) }
}
export type CommData = ReturnType<typeof useCorrespondence>
