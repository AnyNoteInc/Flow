import { useState } from 'react'
import { Button, Chip } from '@flow/design-system'
import { issueStatusWatch, type EventCard, type EventOperation, type WatchProposalCard, type WatchDecision } from '@flow/shared'
import { Eye } from './icons'
import { actionLabels, watchDate, watchSources, type WatchData } from './watch-data'
import { workflowLink } from './routes'

export function FollowIssue({ project, issue, runId, data }: { project: string; issue: string; runId: string; data: WatchData }) {
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState(false)
  const { generation } = data
  if (generation === undefined || issue !== 'PAY-241') return null
  const watching = data.items.find(w => w.project === project && w.target === issue && w.source === 'jira' && w.status === 'waiting')
  if (watching) return <a className="run-link" href={'#/watches?id=' + watching.id}><Eye size={18} />В наблюдениях</a>
  async function start() {
    if (busy || generation === undefined || !window.flow) return
    setBusy(true)
    fail(false)
    try { await window.flow.watches.create({ generation, input: issueStatusWatch(project, issue, 'Done'), runId }) }
    catch { fail(true) }
    finally { setBusy(false) }
  }
  return <>
    <Button disabled={busy || data.loading || data.failed} variant="tonal" onClick={() => void start()}><Eye size={18} />Следить за {issue}</Button>
    {error && <p role="alert">Не удалось создать наблюдение за задачей.</p>}
  </>
}

const status = { pending: 'Новая карточка', read: 'Прочитано', approved: 'Запуск принят', rejected: 'Запуск отклонён',
  expired: 'Запрос устарел', applying: 'Ожидает запуска' }
export function ObservationCard({ item, generation, onResult }: {
  item: EventCard; generation: number; onResult: (text: string) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState(false)
  const { id, version, digest, hit, launch } = item
  const { action } = hit
  async function decide(decision: WatchDecision['decision']) {
    if (busy || !window.flow) return
    setBusy(true)
    fail(false)
    try {
      const result = await window.flow.inbox.decideWatch({ generation, input: { id, version, digest, decision } })
      onResult(status[result.status])
    } catch { fail(true) }
    finally { setBusy(false) }
  }
  return <article className="decision-card" aria-label={'Наблюдение · ' + hit.target}>
    <header className="decision-source">
      <Chip><Eye size={18} />{watchSources[hit.source]}</Chip>
      <span>{hit.expired ? 'Истёк срок' : 'Наблюдение сработало'}</span>
      <time dateTime={hit.at}>{watchDate(hit.at)}</time>
    </header>
    <h2>{hit.target}</h2><p>{hit.summary}</p>
    {action.kind==='escalate' && <p className="decision-hint">Эскалация · Ответа в срок нет. Нужен ваш следующий шаг.</p>}
    {action.kind === 'suggest' && <p className="decision-hint">Следующий шаг — проверить результат и обсудить его с командой.</p>}
    {action.kind === 'draft' && <div className="decision-draft">
      <h3>Черновик напоминания · Не отправлен</h3>
      <p>Подскажите, пожалуйста, есть ли новости по {hit.target}?</p>
    </div>}
    {action.kind === 'run' && <p>Запрос на запуск · {action.id} · версия {action.version.revision}.
      Прогон займёт один слот. Текст ответа не передаётся в процесс.</p>}
    {item.status !== 'pending' && <p>{status[item.status]}</p>}
    {error && <p role="alert">Состояние изменилось. Проверьте актуальную карточку.</p>}
    <footer>
      {item.status === 'pending' && (launch ? <>
        <Button variant="primary" disabled={busy} onClick={() => void decide('approve')}>Разрешить запуск</Button>
        <Button variant="text" disabled={busy} onClick={() => void decide('reject')}>Отклонить</Button>
      </> : <Button disabled={busy} onClick={() => void decide('read')}>Прочитано</Button>)}
      {item.status === 'applying' && <Button disabled={busy} onClick={() => void decide('retry')}>Повторить применение</Button>}
      {item.status === 'approved' && launch && action.kind === 'run' &&
        <a href={workflowLink(action.id, launch.runId)}>Открыть прогон</a>}
      <a href={'#/watches?id=' + hit.watchId}>Открыть наблюдение</a>
    </footer>
  </article>
}

export function ObservationProposal({ generation, item, operation, onResult }: {
  generation: number; item: WatchProposalCard; operation: EventOperation; onResult: (text: string) => void
}) {
  const [busy, wait] = useState(false)
  const [error, fail] = useState(false)
  const { id, version, digest } = item
  const title = { create: 'Создать наблюдение', update: 'Изменить наблюдение', cancel: 'Снять наблюдение' }[operation.op]
  const input = operation.op === 'create' ? operation.input : operation.op === 'cancel' ? operation.previous :
    { ...operation.previous, ...operation.patch }
  async function decide(decision: 'approve' | 'reject') {
    if (busy || !window.flow) return
    wait(true); fail(false)
    try {
      const card = await window.flow.inbox.decideWatchRequest({ generation, input: { id, version, digest, decision } })
      onResult(card.status === 'approved' ? 'Наблюдение обновлено.' : card.status === 'expired' ? 'Предложение устарело.' : 'Предложение отклонено.')
    } catch { fail(true) } finally { wait(false) }
  }
  return <article className="decision-card" aria-label={title + ' · ' + input.target}>
    <header className="decision-source"><Chip>Запрос Codex</Chip>{watchDate(item.createdAt)}</header>
    <h2>{title} · {input.target}</h2>
    <p>{watchSources[input.source]} · {actionLabels[input.action.kind]}
      {input.action.kind === 'run' && ' · ' + input.action.id + ' · версия ' + input.action.version.revision}</p>
    <p>{input.repeat ? 'Каждый раз' : 'Однократно'} · {input.expiresAt ? 'До ' + watchDate(input.expiresAt) : 'Срок по умолчанию'}
      {' · По сроку — ' + actionLabels[input.onExpiry].toLowerCase()}</p>
    <details><summary>Все условия и изменения</summary><pre className="command-graph">{JSON.stringify(operation, null, 2)}</pre></details>
    {error && <p role="alert">Не удалось применить решение. Проверьте срок, права и лимит наблюдений.</p>}
    {item.status === 'pending' ? <footer>
      <Button disabled={busy} variant="primary" onClick={() => void decide('approve')}>Подтвердить действие</Button>
      <Button disabled={busy} onClick={() => void decide('reject')}>Отклонить</Button>
    </footer> : <p>{item.status === 'approved' ? 'Согласовано' : item.status === 'expired' ? 'Устарело' : 'Отклонено'}</p>}
  </article>
}
