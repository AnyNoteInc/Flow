import { useState } from 'react'
import { Button, Chip } from '@flow/design-system'
import type { CommandCard } from '@flow/shared'
import { triggerText } from './trigger-text'
import { workflowLink } from './workflow-shelf'

const operations = { start: 'Запуск процесса', stop: 'Остановка прогона', retry: 'Повтор прогона' }
const state = { applying: 'Одобрено · Не применено', pending: 'Ожидает решения', approved: 'Одобрено', rejected: 'Отклонено', expired: 'Устарело' }
export function CommandReview({ item, onResult }: { item: CommandCard; onResult: (text: string) => void }) {
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState(false)
  const { id, version, digest, command: { workflowId, action, changes, requester } } = item
  const title = action.kind === 'draft' ? 'Правка черновика' : action.kind === 'route' ? 'Запуск по правилу' : operations[action.operation]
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
  return <article className="decision-card" aria-label={title + ' · ' + workflowId}>
    <header className="decision-source">
      <Chip>{title}</Chip><span>{workflowId} · {state[item.status]}</span>
      <time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString('ru-RU')}</time>
    </header>
    <h2>{action.kind === 'draft' ? action.graph.name : action.event.title}</h2>
    <p>{action.kind === 'route' ? 'Правило · ' + action.rule.id : 'Тред Codex · ' + requester.slice(0, 8)}</p>
    <section className="publication-details">
      {action.kind === 'draft' && item.command.tool === 'workflow_triggers' && <p>
        Новый способ запуска · {triggerText(action.graph.trigger)}
      </p>}
      <ul>{changes.map((line, i) => <li key={i}>{line}</li>)}</ul>
      {action.kind === 'draft' ? <details><summary>Все параметры предлагаемой версии</summary>
        <pre className="command-graph">{JSON.stringify(action.graph, null, 2)}</pre></details> : <>
        <p>{action.event.project} · {action.version ? 'Версия ' + action.version.revision : 'Встроенный процесс'} · Приоритет {action.kind === 'route' ? action.rule.priority : action.priority}</p>
        <p>Прогон {action.runId.slice(0, 8)}{action.kind === 'execution' && action.priorId && <> · Повтор <a href={workflowLink(workflowId, action.priorId)}>{action.priorId.slice(0, 8)}</a></>}</p>
        <details><summary>Входные данные</summary><pre className="command-graph">{JSON.stringify(action.event, null, 2)}</pre></details>
      </>}
    </section>
    {action.kind === 'draft' && <p>Изменится только черновик. Для публикации потребуется отдельное решение.</p>}
    {item.status === 'approved' && (action.kind === 'draft' ?
      <p>Продолжить проверку и согласование можно на схеме или в её помощнике.</p> :
      <a href={workflowLink(workflowId, action.runId)}>Открыть прогон</a>)}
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
