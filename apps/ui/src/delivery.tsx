import { useEffect, useState } from 'react'
import { Chip } from '@flow/design-system'
import type { Delivery, MemoryProposal, RequestResult } from '@flow/shared'
import { ArrowRight, GitBranch, MessagesSquare } from './icons'
import './delivery.css'

/** `runId` asks for a link to the run. */
export function DeliveryResult({ result, runId }: { result: Delivery; runId?: string }) {
  const { target, commit } = result
  // An older «Поток» delivered to the GitLab of a company (S8-04).
  const company = result.mode === 'live'
  const branch = target.branch.slice(0, target.branch.indexOf('-') + 9) + '…'
  return <section className="delivery" aria-label={company ? 'Результат прогона' : 'Результат тестового прогона'}>
    <div className="delivery-title">
      <h3><GitBranch size={22} />{result.stage === 'push' ? company ? 'Ветка' : 'Тестовая ветка' : (company ? 'MR !' : 'Тестовый MR !') + result.mr.iid}</h3>
      <Chip>GitLab · {target.repository}</Chip>
    </div>
    <div className="delivery-ref">
      <span title={target.branch}>{branch}</span> <ArrowRight size={16} /> {target.base}
      <code title={commit}>{commit.slice(0, 8)}</code>
    </div>
    {result.stage === 'draft' && <>
      <h4><MessagesSquare size={19} />{target.channel ? 'Черновик ответа · #' + target.channel : 'Черновик ответа'}</h4>
      <pre tabIndex={0} aria-label="Текст черновика">{result.text}</pre>
      <div className="delivery-meta">
        <span>{company ? 'Сообщение не отправлено. Текст можно скопировать' : 'Сообщение не отправлено'}</span>
        {runId && <a href={'#/processes?run=' + runId}>Открыть прогон <ArrowRight size={16} /></a>}
      </div>
    </>}
  </section>
}

/** Drafts belong to the signed-in person: another session reads its own (S8-04). */
export function useDrafts(generation: number | undefined) {
  const [items, setItems] = useState<RequestResult<'inbox.drafts'>>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let current = 0
    setItems(undefined)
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
  }, [generation])
  return { items, failed }
}

export function Drafts({ items, failed, memory }: ReturnType<typeof useDrafts> & { memory: MemoryProposal[] }) {
  if (failed) return <p className="inbox-notice" role="alert">Не удалось загрузить черновики.</p>
  if (!items) return <p className="inbox-notice">Загружаем…</p>
  if (!items.length && !memory.length) return <div className="empty">
    <div className="empty-art"><MessagesSquare size={46} /></div>
    <h2>Черновиков нет</h2><p>Здесь появятся черновики ответов после одобрения изменений.</p>
  </div>
  return <div className="drafts">{memory.map((proposal, i) => <article className="decision-card" key={i}>
    <h3>Черновик MR · {'key' in proposal.scope && proposal.scope.key}</h3>
    <code>.flow/memory.md</code><p>+ {proposal.text}</p><Chip>Не отправлен</Chip>
  </article>)}{items.map(({ result, runId }) =>
    <DeliveryResult key={runId} result={result} runId={runId} />)}</div>
}
