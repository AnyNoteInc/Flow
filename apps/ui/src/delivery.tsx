import { useEffect, useState, type ReactNode } from 'react'
import { commHref, responseLabels, type CommData } from './comm-data'
import { Button, Chip } from '@flow/design-system'
import type { Delivery, MemoryProposal, RequestResult } from '@flow/shared'
import { ArrowRight, GitBranch, MessagesSquare } from './icons'
import './delivery.css'

// `source` is the run itself; `runId` asks for a link to it.
export function DeliveryResult({ result, source, runId, linked }: { result: Delivery; source: string; runId?: string; linked?: boolean }) {
  const { target, commit } = result
  const [failed, setFailed] = useState(false)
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
    {company && result.stage !== 'push' && <div>
      <Button variant="tonal" onClick={() => {
        setFailed(false)
        window.flow?.runs.openMergeRequest(source).catch(() => setFailed(true))
      }}>Открыть в GitLab</Button>
      {failed && <p role="alert">Не удалось открыть MR. Проверьте подключение GitLab.</p>}
    </div>}
    {result.stage === 'draft' && <>
      <h4><MessagesSquare size={19} />{target.channel ? 'Исходный черновик в Mattermost · #' + target.channel : 'Черновик ответа'}</h4>
      <pre tabIndex={0} aria-label="Текст черновика">{result.text}</pre>
      <div className="delivery-meta">
        <span>{company ? 'Сообщение не отправлено. Текст можно скопировать' : runId && !linked ? 'Сообщение не отправлено' : 'Решение об отправке принимается отдельно в «Сообщениях»'}</span>
        {runId && <a href={'#/processes?run=' + runId}>Открыть прогон <ArrowRight size={16} /></a>}
      </div>
    </>}
  </section>
}

export function Drafts({ memory = [], quiet, conversations, action }: {
  memory?: MemoryProposal[]; quiet?: boolean; conversations?: CommData; action?: (runId: string) => ReactNode
}) {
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
    <section key={runId}><DeliveryResult result={result} source={runId} runId={runId} linked={!!conversations?.candidates?.find(c => c.runId === runId)?.conversation} />
      {action ? action(runId) : conversations && <PrepareReply runId={runId} data={conversations}/>}</section>)}</div>
}

function PrepareReply({ runId, data }: { runId: string; data: CommData }) {
  const [busy, wait] = useState(false)
  const [error, fail] = useState(false)
  const { generation, candidates, accounts } = data
  const candidate = candidates?.find(c => c.runId === runId)
  if (!candidate || generation === undefined) return null
  if (candidate.conversation) return <a href={commHref(candidate.conversation.id)} className="mr-reply-link">
    {candidate.conversation.sender === 'bot' ? 'Бот проекта' : 'Личный ответ'} · {responseLabels[candidate.conversation.status]} · Открыть беседу <ArrowRight size={16}/></a>
  async function prepare(sender: 'user' | 'bot') {
    const access = accounts.find(a => a.channel === 'mattermost' && a.purpose === (sender === 'user' ? 'personal' : 'notices'))
    if (!access || generation === undefined || busy) return
    fail(false); wait(true)
    try {
      const { channel, connection, revision } = access
      if (!access.enabled) await window.flow!.comms.configure({ generation, access: { channel, connection, revision, enabled: true, allowReply: true } })
      const id = await window.flow!.comms.compose({ generation, runId, sender })
      location.hash = commHref(id)
    } catch { fail(true) } finally { wait(false) }
  }
  const enabled = (type: 'personal' | 'notices') => accounts.some(a => a.channel === 'mattermost' && a.purpose === type && a.enabled)
  return <section className="mr-prepare">
    <p>Выберите отправителя. Для отправки понадобится отдельное одобрение.</p>
    <Button variant="tonal" disabled={busy} onClick={() => prepare('user')}>
      {enabled('personal') ? 'Подготовить личный ответ' : 'Подключить Mattermost и подготовить ответ'}</Button>
    <Button disabled={busy} onClick={() => prepare('bot')}>
      {enabled('notices') ? 'Подготовить уведомление от бота' : 'Включить бота и подготовить уведомление'}</Button>
    {error && <p role="alert">Не удалось подготовить ответ. Проверьте результат прогона и подключение.</p>}
  </section>
}
