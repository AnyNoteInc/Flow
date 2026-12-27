import { useEffect, useRef, useState } from 'react'
import { Button, Card, Textarea } from '@flow/design-system'
import type { AssistantReply, GraphRevision, WorkflowChatLink, WorkflowDocument, WorkflowTestReport } from '@flow/shared'
import { CheckCircle2, Inbox, Sparkle, Spline, Eye } from './icons'
import { Markdown } from './markdown'
import { useOwnerGeneration } from './owner'
import { workflowLink } from './routes'
import { SidePanel } from './side-panel'
import { stepNames, TestReport } from './workflow-test'

export function WorkflowLinks({ links }: { links: WorkflowChatLink[] }) {
  return links.length > 0 && <div className="workflow-links">
    {links.map((item, i) => item.kind === 'watch' ?
      <a key={i} href={'#/watches?id=' + item.watchId}><Eye size={18} />Открыть наблюдение</a> : item.kind === 'decision' ?
      <a key={i} href={'#/inbox?item=' + item.cardId}><Inbox size={18} />Решение во «Входящих»</a> :
      item.kind === 'run' ? <a key={i} href={workflowLink(item.id, item.runId)}>Открыть прогон</a> :
      item.kind === 'draft' ? <a key={i} href={workflowLink(item.id)}><Spline size={18} />Текущая схема</a> :
        <a key={i} href={workflowLink(item.id) + '&test=' + item.testId + '&revision=' + item.version.revision}>
          <CheckCircle2 size={18} />Отчёт о проверке</a>)}
  </div>
}

export function WorkflowReportPage({ id, test, revision }: { id: string; test: string; revision: number }) {
  const [report, result] = useState<{ value: WorkflowTestReport; names: ReadonlyMap<string, string> } | null>()
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let current = true
    void api.workflows.version({ id, revision }).then(async version => {
      const value = await api.workflows.lastTest({ id, version: { revision, digest: version.digest } })
      if (current) result(value?.testId === test ? { value, names: stepNames(version.graph) } : null)
    }).catch(() => { if (current) result(null) })
    return () => { current = false }
  }, [id, test, revision])
  return <>
    <a href={workflowLink(id)}>Открыть процесс</a>
    {report ? <Card><TestReport {...report} /></Card> : report === null ?
      <p role="alert">Этот отчёт больше не относится к процессу. Проверьте процесс ещё раз на его странице.</p> : <p>Открываем отчёт…</p>}
  </>
}

/** «Изменить с Codex»: the person says what to change, Codex writes it into the draft, checks it and asks to publish. */
export function WorkflowAssistant({ graph, flush, asking, setAsking, canRun, live, close }: {
  graph: WorkflowDocument; flush: () => Promise<GraphRevision | undefined>; asking: boolean; setAsking: (value: boolean) => void
  canRun: boolean; live: boolean; close: () => void
}) {
  const conversation = graph.nodes.some(node => node.type === 'communicate')
  const [text, setText] = useState(live ? '' : 'Добавь проверку сводки')
  const [reply, setReply] = useState<AssistantReply>()
  const [error, setError] = useState('')
  const generation = useOwnerGeneration()
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  // Another account sees neither the question nor the answer of the last one.
  useEffect(() => { setReply(undefined); setError('') }, [generation])
  async function request(message = text) {
    if (asking || generation === undefined || !message.trim() || !window.flow) return
    setAsking(true)
    setReply(undefined)
    setError('')
    try {
      const version = await flush()
      if (!version) return setError('Сначала заполните отмеченные поля: Codex работает с сохранённым черновиком.')
      const value = await window.flow.workflows.assist({ generation, id: graph.id, version, text: message.trim() })
      if (alive.current) { setReply(value); if (live) setText('') }
    } catch { if (alive.current) setError('Codex не ответил. Проверьте вход в ChatGPT и повторите.') }
    finally { setAsking(false) }
  }
  return <SidePanel title="Изменить с Codex" icon={<span className="workflow-tile-icon"><Sparkle size={20} /></span>} close={close}
    note="Codex поправит черновик этого процесса. Опубликовать правки сможете только вы.">
    <form className="step-panel workflow-help" onSubmit={event => { event.preventDefault(); void request(conversation ? 'Проверь схему ответа на сообщение' : text) }}>
      {generation === undefined ? <p>Для этого нужен вход в ChatGPT. <a href="#/extensions/connections">Войти</a></p> : <>
        {!conversation && <Textarea aria-label="Что изменить" placeholder="Например: добавь агента, который проверит план" rows={4} value={text} maxLength={2000} readOnly={asking} autoFocus
          onChange={event => setText(event.target.value)} />}
        <div className="workflow-actions"><Button type="submit" variant="primary" disabled={asking || (!conversation && !text.trim())}>{conversation ? 'Проверить черновик с Codex' : 'Изменить'}</Button>
          {canRun && !live && <Button disabled={asking} onClick={() => void request('Запусти утверждённую сводку')}>Запросить запуск через Codex</Button>}</div>
      </>}
      {asking && <p role="status">Codex работает над процессом…</p>}
      {error && <p role="alert">{error}</p>}
      {reply && <><div role="status"><Markdown text={reply.text} /></div><WorkflowLinks links={reply.links} /></>}
    </form>
  </SidePanel>
}
