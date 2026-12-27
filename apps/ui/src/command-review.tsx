import { useState } from 'react'
import { Button, Chip } from '@flow/design-system'
import type { CommandCard } from '@flow/shared'
import { triggerText } from './trigger-text'
import { workflowLink } from './routes'

const operations = { start: 'Запуск процесса', stop: 'Остановка прогона', retry: 'Повтор прогона' }
const state = { applying: 'Ещё не применено', approved: 'Одобрено', rejected: 'Отклонено', expired: 'Не действует' }
export function CommandReview({ item, onResult }: { item: CommandCard; onResult: (text: string) => void }) {
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState(false)
  const { id, version, digest, command: { workflowId, action, changes, conversation } } = item
  const title = action.kind === 'draft' ? 'Правка черновика' : action.kind === 'route' ? 'Запуск по правилу' : operations[action.operation]
  const priority = action.kind === 'route' ? action.rule.priority : action.kind === 'execution' ? action.priority : 0
  // The run that is stopped or repeated; one that is only going to start has nothing to open yet.
  const named = action.kind !== 'execution' || item.status === 'approved' ? undefined : action.operation === 'stop' ? action.runId : action.priorId
  async function decide(decision: 'approve' | 'reject' | 'retry') {
    if (!window.flow || busy) return
    setFailure(false)
    setBusy(true)
    try {
      const result = decision === 'retry' ? await window.flow.inbox.retryCommand(id) :
        await window.flow.inbox.decideCommand({ id, version, digest, decision })
      if (result.status === 'applying') { setFailure(true); return }
      onResult(result.status === 'approved' ? conversation ? 'Принято. Агент продолжит в чате.' : 'Принято.' :
        result.status === 'expired' ? 'Запрос больше не действует: процесс изменился.' : 'Отклонено.')
    } catch { setFailure(true) } finally { setBusy(false) }
  }
  return <article className="decision-card" aria-label={title + ' · ' + workflowId}>
    <header className="decision-source">
      <Chip>{title}</Chip>{item.status !== 'pending' && <span>{state[item.status]}</span>}
      <time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</time>
    </header>
    <h2>{action.kind === 'draft' ? action.graph.name : action.event.title}</h2>
    {action.kind === 'route' && <p>По правилу «{action.rule.id}»</p>}
    <section className="publication-details">
      {action.kind === 'draft' && item.command.tool === 'workflow_triggers' && <p>
        Новый способ запуска · {triggerText(action.graph.trigger)}
      </p>}
      {changes.length > 1 ? <ul>{changes.map((line, i) => <li key={i}>{line}</li>)}</ul> : changes.map(line => <p key={line}>{line}</p>)}
      {action.kind === 'draft' ? <details><summary>Вся схема</summary>
        <pre className="command-graph">{JSON.stringify(action.graph, null, 2)}</pre></details> : <>
        <p>{action.event.project} · {action.version ? 'Версия ' + action.version.revision : 'Встроенный процесс'}{!!priority && ' · Приоритет ' + priority}</p>
        {named && <a href={workflowLink(workflowId, named)}>Открыть прогон</a>}
        <details><summary>Входные данные</summary><pre className="command-graph">{JSON.stringify(action.event, null, 2)}</pre></details>
      </>}
    </section>
    {action.kind === 'draft' && <p>Изменится только черновик. О публикации «Поток» спросит отдельно.</p>}
    {item.status === 'approved' && action.kind !== 'draft' && <a href={workflowLink(workflowId, action.runId)}>Открыть прогон</a>}
    {failure && <p role="alert">Не удалось применить команду. Проверьте состояние процесса.</p>}
    <footer>
      {item.status === 'applying' && <Button disabled={busy} onClick={() => void decide('retry')}>Повторить применение</Button>}
      {item.status === 'pending' && <>
        <Button disabled={busy} variant="primary" onClick={() => void decide('approve')}>{action.kind === 'draft' ? 'Принять правку' : 'Подтвердить действие'}</Button>
        <Button disabled={busy} variant="text" onClick={() => void decide('reject')}>Отклонить</Button>
      </>}
      <a href={workflowLink(workflowId)}>К процессу</a>
    </footer>
  </article>
}
