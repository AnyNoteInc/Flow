import { useEffect, useRef, useState } from 'react'
import { Button, Card } from '@flow/design-system'
import type { AssistantReply, VersionedWorkflow, WorkflowChatLink, WorkflowTestReport } from '@flow/shared'
import { Bot, CheckCircle2, Inbox, Spline, Eye } from './icons'
import { Markdown } from './markdown'
import { workflowLink } from './routes'
import { TestReport } from './workflow-test'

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
  const [report, result] = useState<{ value: WorkflowTestReport; fromMessage: boolean } | null>()
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let current = true
    void api.workflows.version({ id, revision }).then(async version => {
      const value = await api.workflows.lastTest({ id, version: { revision, digest: version.digest } })
      if (current) result(value?.testId === test ? { value, fromMessage: version.graph.trigger.kind === 'message' } : null)
    }).catch(() => { if (current) result(null) })
    return () => { current = false }
  }, [id, test, revision])
  return <>
    <a href={workflowLink(id)}>К текущей схеме</a>
    {report ? <TestReport {...report} /> : report === null ?
      <p role="alert">Этот отчёт недоступен. На схеме можно повторить проверку.</p> : <p>Открываем отчёт…</p>}
  </>
}

export function WorkflowAssistant({ draft, busy, setBusy, refreshed, canRun, live = false }: {
  draft: VersionedWorkflow; live?: boolean; canRun: boolean; busy: boolean; setBusy: (value: boolean) => void; refreshed: () => void
}) {
  const conversation = draft.graph.nodes.some(node => node.type === 'communicate')
  const [expanded, toggle] = useState(false)
  const [text, setText] = useState(live ? '' : 'Добавь проверку сводки')
  const [reply, setReply] = useState<AssistantReply>()
  const [error, setError] = useState(false)
  const [generation, setGeneration] = useState<number>()
  const serial = useRef(0)
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let received = false
    let current: number | undefined
    function update(value: number) {
      if (value === current) return
      current = value
      serial.current++
      setGeneration(current)
      setText(live ? '' : 'Добавь проверку сводки')
      setReply(undefined)
      setError(false)
    }
    const stop = api.on('chat.changed', info => { received = true; update(info.generation) })
    void api.chat.state('main').then(info => { if (!received) update(info.generation) }, () => { if (!received) setError(true) })
    return () => { received = true; serial.current++; stop() }
  }, [live])
  async function request(message = text) {
    if (busy || generation === undefined || !message.trim() || !window.flow) return
    const ticket = serial.current
    setBusy(true)
    setReply(undefined)
    setError(false)
    const { revision, digest, graph } = draft
    try {
      const value = await window.flow.workflows.assist({ generation, id: graph.id, version: { revision, digest }, text: message.trim() })
      if (ticket !== serial.current) return
      setReply(value)
      refreshed()
    } catch { if (ticket === serial.current) setError(true) }
    finally { setBusy(false) }
  }
  return <section className="workflow-help">
    <Button variant="tonal" aria-expanded={expanded} onClick={() => toggle(!expanded)}>
      <Bot size={20} />Помощник схемы</Button>
    {expanded && <Card>
      <h3>{conversation ? 'Проверка схемы ответа' : 'Изменить с Codex'}</h3>
      <p>{live ? 'Правки попадают в черновик' : 'Тестовая запись'} · Только этот процесс · Память выключена</p>
      {conversation ?
        <Button variant="primary" disabled={busy || generation === undefined}
          onClick={() => void request('Проверь схему ответа на сообщение')}>Проверить черновик с Codex</Button> :
        <form onSubmit={event => { event.preventDefault(); void request() }}>
          <input className="flow-field" aria-label="Правка схемы" placeholder={live ? 'Что изменить в процессе?' : undefined} value={text} onChange={event => setText(event.target.value)}
            maxLength={2000} disabled={busy} />
          <Button type="submit" variant="primary" disabled={generation === undefined || busy || !text.trim()}>Предложить правку</Button>
        </form>}
      {canRun && <Button disabled={busy || generation === undefined}
        onClick={() => void request('Запусти утверждённую сводку')}>Запросить запуск через Codex</Button>}
      {busy && <p role="status">Codex обрабатывает запрос…</p>}
      {error && <p role="alert">Не удалось выполнить запрос. Проверьте версию и права помощника.</p>}
      {reply && <><div role="status"><Markdown text={reply.text} /></div><WorkflowLinks links={reply.links} /></>}
    </Card>}
  </section>
}
