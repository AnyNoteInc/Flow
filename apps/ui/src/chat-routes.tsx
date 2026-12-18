import { useEffect, useRef, useState } from 'react'
import { Button, Chip } from '@flow/design-system'
import type { ChatRoute, ChatRouteOption, ChatMessage, Citation, Conversation, HistoryItem, RunDetail, SourceExcerpt } from '@flow/shared'
import { WorkflowLinks } from './workflow-links'
import { names, states } from './run-labels'

const choices = { personal: 'Личный чат', design: 'Создание процесса', question: 'Вопросы по коду', watch: 'Наблюдения' } as const
function routeId(route: ChatRoute) {
  return route.kind === 'process' ? [route.id, route.version.revision, route.version.digest].join(':') : route.kind
}
function label(route: ChatRoute) {
  return route.kind === 'process' ? route.id + ' · версия ' + route.version.revision : choices[route.kind]
}
export function RouteSelect({ route, disabled, choose }: {
  route: ChatRoute; disabled: boolean; choose: (route: ChatRoute) => void
}) {
  const [targets, setTargets] = useState<ChatRouteOption[]>()
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let serial = 0
    const refresh = () => {
      const request = ++serial
      void api.chat.targets().then(value => {
        if (request === serial) setTargets(value)
      }, () => { if (request === serial) setTargets([]) })
    }
    const stop = [api.on('engine.changed', refresh), api.on('workflows.changed', refresh)]
    refresh()
    return () => { serial++; stop.forEach(fn => fn()) }
  }, [])
  const current = routeId(route)
  return <select className="flow-field route-choice" aria-label="Маршрут чата" value={current} disabled={disabled}
    onChange={event => {
      const value = event.target.value
      if (value === 'personal' || value === 'design' || value === 'question' || value === 'watch') choose({ kind: value })
      else {
        const target = targets?.find(t => routeId(t) === value)
        if (target) choose({ kind: 'process', id: target.id, version: target.version })
      }
    }}>
    {Object.entries(choices).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
    {route.kind === 'process' && !targets?.some(t => routeId(t) === current) &&
      <option disabled value={current}>{label(route)} · {targets ? 'Недоступен' : 'Проверяем…'}</option>}
    {!!targets?.length && <optgroup label="Запустить процесс">{targets.map(t =>
      <option key={routeId(t)} value={routeId(t)}>{t.name} · версия {t.version.revision}</option>)}</optgroup>}
  </select>
}

function CitationView({ generation, citation }: { generation: number; citation: Citation }) {
  const [source, show] = useState<SourceExcerpt | null>()
  const fragment = useRef<HTMLPreElement>(null)
  useEffect(() => { if (source) fragment.current?.scrollIntoView({ block: 'nearest' }) }, [source])
  async function load() {
    if (source) return show(undefined)
    try { show(await window.flow!.chat.excerpt({ threadId: 'main', generation, citation })) }
    catch { show(null) }
  }
  return <div className="chat-citation">
    <Button variant="tonal" aria-expanded={!!source} onClick={() => void load()}>{citation.file} · строка {citation.line}</Button>
    {source === null && <p role="alert">Этот фрагмент больше недоступен.</p>}
    {source && <pre ref={fragment} aria-label="Фрагмент учебного проекта">{source.lines.map((line, i) =>
      <code key={i} data-focus={source.start + i === source.line}>{source.start + i}  {line}</code>)}</pre>}
  </div>
}

function ChatRun({ id, archive }: { id: string; archive: boolean }) {
  const [run, setRun] = useState<RunDetail | null>()
  const [failed, setFailed] = useState(false)
  const [pending, setPending] = useState(false)
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let serial = 0
    const refresh = () => {
      const request = ++serial
      void api.runs.get(id).then(value => {
        if (request === serial) { setRun(value); setFailed(false) }
      }, () => { if (request === serial) setRun(null) })
    }
    const stop = [api.on('runs.changed', item => { if (item.id === id) refresh() }),
      api.on('run.step', item => { if (item.runId === id) refresh() })]
    refresh()
    return () => { serial++; stop.forEach(fn => fn()) }
  }, [id])
  async function cancel() {
    if (!run || run.id !== id) return
    setPending(true)
    try { await window.flow!.runs.control({ kind: 'cancel', runId: id, revision: run.controlRevision }) }
    catch { setFailed(true) }
    finally { setPending(false) }
  }
  if (!run) return <p>{run === null ? 'Прогон недоступен.' : 'Получаем шаги…'}</p>
  return <div className="chat-run">
    <Chip data-run={run.status}>{states[run.status]}</Chip>
    {!archive && !run.finishedAt && <Button disabled={pending} onClick={() => void cancel()}>Остановить прогон</Button>}
    {!!run.steps.length && <ol>{run.steps.map(step => <li key={step.id}>{names[step.kind]} · {states[step.status]}</li>)}</ol>}
    {failed && <p role="alert">Остановить прогон не удалось. Проверьте его состояние.</p>}
  </div>
}

export function Transcript({ generation, messages, archive = false }: {
  generation: number; messages: ChatMessage[]; archive?: boolean
}) {
  return messages.map((message, index) =>
    <article key={index} data-role={message.role}>
      <strong>{message.role === 'user' ? 'Вы' : message.links?.some(item => item.kind === 'run') ? 'Поток' : 'Codex'}</strong>
      <p>{message.text}</p>
      {message.references?.map(citation => <CitationView key={citation.file + citation.line} citation={citation} generation={generation} />)}
      {message.links?.map(item => item.kind === 'run' && <ChatRun key={item.runId} id={item.runId} archive={archive} />)}
      {message.links && <WorkflowLinks links={message.links} />}
    </article>)
}

export function ChatHistory({ generation }: { generation: number }) {
  const [list, setList] = useState<HistoryItem[]>()
  const [archive, setArchive] = useState<Conversation>()
  const [failed, setFailed] = useState(false)
  const serial = useRef(0)
  useEffect(() => {
    const ticket = ++serial.current
    void window.flow!.chat.history({ threadId: 'main', generation }).then(items => {
      if (ticket === serial.current) setList(items)
    }, () => { if (ticket === serial.current) setFailed(true) })
    return () => { serial.current++ }
  }, [generation])
  async function open(id: string) {
    const ticket = ++serial.current
    setFailed(false)
    try {
      const item = await window.flow!.chat.archive({ threadId: 'main', generation, id })
      if (ticket === serial.current) setArchive(item)
    } catch { if (ticket === serial.current) setFailed(true) }
  }
  return <div className="chat-content chat-history" aria-label="История чатов">
    {failed && <p role="alert">Не удалось получить историю чата.</p>}
    {archive ? <>
      <div><Button onClick={() => setArchive(undefined)}>Все чаты</Button> {label(archive.route)} · Только чтение</div>
      <Transcript generation={generation} messages={archive.messages} archive />
    </> : <>
      <h2>История чатов</h2>
      {list?.length === 0 && <p>Здесь появятся ваши диалоги.</p>}
      {list?.map(item => <Button key={item.id} onClick={() => void open(item.id)}><span>{item.title}</span>
        <small>{label(item.route)} · {new Date(item.updatedAt).toLocaleString('ru-RU')}</small></Button>)}
    </>}
  </div>
}
