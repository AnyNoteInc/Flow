import { useState } from 'react'
import { Button, Chip } from '@flow/design-system'
import type { CommandCard } from '@flow/shared'
import { workflowLink } from './workflow-shelf'

const title = { draft: 'Правка черновика' }
const state = { applying: 'Одобрено · Не применено', pending: 'Ожидает решения', approved: 'Одобрено', rejected: 'Отклонено', expired: 'Устарело' }
export function CommandReview({ item, onResult }: { item: CommandCard; onResult: (text: string) => void }) {
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState(false)
  const { id, version, digest, command: { workflowId, action, changes, requester } } = item
  async function decide(decision: 'approve' | 'reject' | 'retry') {
    if (!window.flow || busy) return
    setFailure(false)
    setBusy(true)
    try {
      const result = decision === 'retry' ? await window.flow.inbox.retryCommand(id) :
        await window.flow.inbox.decideCommand({ id, version, digest, decision })
      if (result.status === 'applying') { setFailure(true); return }
      onResult(result.status === 'approved' ? 'Предложение принято.' :
        result.status === 'expired' ? 'Запрос устарел. Проверьте актуальную версию.' : 'Запрос отклонён.')
    } catch { setFailure(true) } finally { setBusy(false) }
  }
  return <article className="decision-card" aria-label={title[action.kind] + ' · ' + workflowId}>
    <header className="decision-source">
      <Chip>{title[action.kind]}</Chip><span>{workflowId} · {state[item.status]}</span>
      <time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString('ru-RU')}</time>
    </header>
    <h2>{action.graph.name}</h2>
    <p>Тред Codex · {requester.slice(0, 8)}</p>
    <section className="publication-details">
      <ul>{changes.map((line, i) => <li key={i}>{line}</li>)}</ul>
      <details><summary>Все параметры предлагаемой версии</summary>
        <pre className="command-graph">{JSON.stringify(action.graph, null, 2)}</pre></details>
    </section>
    <p>Изменится только черновик. Для публикации потребуется отдельное решение.</p>
    {item.status === 'approved' && <p>Продолжить проверку и согласование можно на схеме или в её помощнике.</p>}
    {failure && <p role="alert">Не удалось применить команду. Проверьте состояние процесса.</p>}
    <footer>
      {item.status === 'applying' && <Button disabled={busy} onClick={() => void decide('retry')}>Повторить применение</Button>}
      {item.status === 'pending' && <>
        <Button disabled={busy} variant="primary" onClick={() => void decide('approve')}>Принять правку</Button>
        <Button disabled={busy} variant="text" onClick={() => void decide('reject')}>Отклонить</Button>
      </>}
      <a href={workflowLink(workflowId)}>К процессу</a>
    </footer>
  </article>
}
