import { useEffect, useState } from 'react'
import { needsReply, type RequestResult, type CommCandidate, type CommChannel, type CommList, type CommRow, type CommStatus } from '@flow/shared'

export const channelNames = { mattermost: 'Mattermost', mail: 'Почта', telegram: 'Telegram' } satisfies Record<CommChannel, string>
export const responseLabels = {
  analyzing: 'Идёт разбор', draft: 'Черновик готов', manual: 'Нужен ваш ответ', info: 'К сведению',
  review: 'Нужна повторная проверка', later: 'Отложено', queued: 'Одобрено', unknown: 'Доставка не подтверждена',
  sent: 'Доставлено в учебный канал', rejected: 'Ответ отклонён', failed: 'Канал отклонил ответ', removed: 'Сообщение удалено',
} satisfies Record<CommStatus, string>
export const commHref = (id: string) => '#/inbox/messages?item=' + encodeURIComponent(id)
type Snapshot = { generation?: number; accounts: RequestResult<'comms.accounts'>; candidates?: CommCandidate[]; list?: CommList; failed?: boolean }
const empty: Snapshot = { accounts: [] }
export function conversationCards(rows: CommRow[]) {
  return rows.filter(row => needsReply(row.status) || ['sent','rejected'].includes(row.status)).map(row => ({
    comm: row, id: row.id, createdAt: new Date(row.at).toISOString(), status: needsReply(row.status) ? 'pending' : 'closed',
  }))
}
export function useCorrespondence(generation?: number) {
  const [data, set] = useState<Snapshot>(empty)
  const [retry, reload] = useState(0)
  useEffect(() => {
    const api = window.flow
    if (!api || generation === undefined) { set(empty); return }
    let serial = 0
    const load = () => {
      const request = ++serial
      const session = { generation }
      void Promise.all([api.comms.accounts(session), api.comms.list(session), api.comms.candidates(session)]).then(([accounts, list, candidates]) => {
        if (request === serial) set({ generation, accounts, list, candidates })
      }, () => {
        if (request === serial) set({ ...empty, generation, failed: true })
      })
    }
    const off = api.on('comms.changed', load)
    const runs = api.on('runs.changed', run => { if (run.workflowId === 'sentry-fix' && run.status === 'completed') load() })
    load()
    return () => { serial++; off(); runs() }
  }, [generation, retry])
  const snapshot = generation === data.generation ? data : empty
  const rows = snapshot.list?.rows ?? []
  return { ...snapshot, rows, cards: conversationCards(rows), reload: () => reload(x => x + 1) }
}
export type CommData = ReturnType<typeof useCorrespondence>
