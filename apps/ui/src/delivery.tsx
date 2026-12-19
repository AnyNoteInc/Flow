import { useEffect, useState } from 'react'
import { Chip } from '@flow/design-system'
import type { Delivery, MemoryProposal, RequestResult } from '@flow/shared'
import { ArrowRight, GitBranch, MessagesSquare } from './icons'
import './delivery.css'

export function DeliveryResult({ result, runId }: { result: Delivery; runId?: string }) {
  const { target, commit } = result
  const branch = target.branch.slice(0, 'flow/payment-'.length + 8) + '…'
  return <section className="delivery" aria-label="Результат тестового прогона">
    <div className="delivery-title">
      <h3><GitBranch size={22} />{result.stage === 'push' ? 'Тестовая ветка' : 'Тестовый MR !' + result.mr.iid}</h3>
      <Chip>GitLab · {target.repository}</Chip>
    </div>
    <div className="delivery-ref">
      <span title={target.branch}>{branch}</span> <ArrowRight size={16} /> {target.base}
      <code title={commit}>{commit.slice(0, 8)}</code>
    </div>
    {result.stage === 'draft' && <>
      <h4><MessagesSquare size={19} />Черновик в Mattermost · #{target.channel}</h4>
      <pre tabIndex={0} aria-label="Текст черновика">{result.text}</pre>
      <div className="delivery-meta">
        <span>Сообщение не отправлено</span>
        {runId && <a href={'#/processes?run=' + runId}>Открыть прогон <ArrowRight size={16} /></a>}
      </div>
    </>}
  </section>
}

export function Drafts({ memory = [], quiet }: { memory?: MemoryProposal[]; quiet?: boolean }) {
  const [items, setItems] = useState<RequestResult<'inbox.drafts'>>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const api = window.flow
    if (!api) { setItems([]); return }
    let current = 0
    function refresh() {
      const request = ++current
      api!.inbox.drafts().then(list => {
        if (request === current) { setItems(list); setFailed(false) }
      }, () => { if (request === current) setFailed(true) })
    }
    const stop = api.on('runs.changed', run => {
      if (run.workflowId === 'sentry-fix' && !['running', 'queued', 'waiting'].includes(run.status)) refresh()
    })
    refresh()
    return () => { current++; stop() }
  }, [])
  if (failed) return <p className="inbox-notice" role="alert">Не удалось загрузить черновики.</p>
  if (!items) return <p className="inbox-notice">Загружаем…</p>
  if (!items.length && !memory.length) return quiet ? null : <div className="empty">
    <div className="empty-art"><MessagesSquare size={46} /></div>
    <h2>Новых сообщений нет</h2><p>Здесь появятся черновики ответов после одобрения изменений.</p>
  </div>
  return <div className="drafts">{memory.map((proposal, i) => <article className="decision-card" key={i}>
    <h3>Черновик MR · {'key' in proposal.scope && proposal.scope.key}</h3>
    <code>.flow/memory.md</code><p>+ {proposal.text}</p><Chip>Не отправлен</Chip>
  </article>)}{items.map(({ result, runId }) =>
    <DeliveryResult key={runId} result={result} runId={runId} />)}</div>
}
