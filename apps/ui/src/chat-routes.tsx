import { useEffect, useRef, useState } from 'react'
import { Button, Chip, Option, OptionGroup, Select } from '@flow/design-system'
import type { RepositoryRegistry, ChatRoute, ChatRouteOption, ChatMessage, Citation, RunDetail, SourceExcerpt } from '@flow/shared'
import { Markdown } from './markdown'
import { KeepAnswer } from './memory-form'
import { WorkflowLinks } from './workflow-links'
import { names, states } from './run-labels'

// `mcp`, `design` and `watch` were chats of their own before S8-07; the training profile still records them so.
const choices = { personal: 'Чат', mcp: 'Чат с MCP', design: 'Создание процесса', question: 'Вопросы по коду', watch: 'Наблюдения' } as const
function routeId(route: ChatRoute) {
  return route.kind === 'process' ? [route.id, route.version.revision, route.version.digest].join(':') : route.kind
}
export function routeLabel(route: ChatRoute) {
  if (route.kind === 'question' && route.project) return 'Код · ' + route.project.id + ' · версия ' + route.project.revision
  if (route.kind === 'branch') return 'Ветка ' + route.name + ' · ' + route.repository
  return route.kind === 'process' ? route.id + ' · версия ' + route.version.revision : choices[route.kind]
}
/** S8-07: one chat with every tool. The recordings of the training profile still have a route each. */
export const offered = (live: boolean) => Object.entries(choices).filter(([value]) => live ? value === 'personal' : value !== 'mcp')

export function RouteSelect({ route, disabled, choose, generation, live = false }: {
  route: ChatRoute; generation: number; disabled: boolean; live?: boolean; choose: (route: ChatRoute) => void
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
  const [sources, load] = useState<{ data: RepositoryRegistry; legacy: boolean }>()
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let serial = 0
    const read = () => {
      const ticket = ++serial
      void Promise.all([api.repos.list({ generation }), api.settings.access()]).then(([data, access]) => {
        if (ticket === serial) load({ data, legacy: access.repo })
      }, () => { if (ticket === serial) load(undefined) })
    }
    const stop = api.on('settings.accessChanged', read)
    read()
    return () => { serial++; stop() }
  }, [generation])
  const current = routeId(route)
  const projects = sources?.data.projects ?? []
  const choice = route.kind === 'question' ? route.project : undefined
  const available = projects.find(repo => repo.availability === 'available')
  function select(id: string) {
    if (id === 'billing-api' && sources?.legacy) return choose({ kind: 'question' })
    const target = projects.find(project => project.item.id === id && project.availability === 'available')
    if (sources && target) choose({ kind: 'question', project: { id, revision: target.item.revision, workspace: sources.data.workspace } })
  }
  const expired = choice && (!projects.some(repo => repo.item.id === choice.id && choice.revision === repo.item.revision &&
    repo.availability === 'available') || sources?.data.workspace !== choice.workspace)
  // Nothing to choose from: the chat itself, and no process to start.
  if (live && route.kind === 'personal' && !targets?.length) return null
  return <><Select className="flow-field route-choice" aria-label="Маршрут чата" value={current} disabled={disabled}
    onChange={value => {
      if (value === 'question' && sources && !sources.legacy && available) select(available.item.id)
      else if (value === 'personal' || value === 'design' || value === 'question' || value === 'watch') choose({ kind: value })
      else {
        const target = targets?.find(t => routeId(t) === value)
        if (target) choose({ kind: 'process', id: target.id, version: target.version })
      }
    }}>
    {offered(live).map(([value, name]) => <Option key={value} value={value}>{name}</Option>)}
    {/* S7-11: a session in a branch starts from «Репозитории» → «Ветки» and stays in its branch. */}
    {route.kind === 'branch' && <Option disabled value={current}>{routeLabel(route)}</Option>}
    {route.kind === 'process' && !targets?.some(t => routeId(t) === current) &&
      <Option disabled value={current}>{routeLabel(route)} · {targets ? 'Недоступен' : 'Проверяем…'}</Option>}
    {!!targets?.length && <OptionGroup label="Запустить процесс">{targets.map(t =>
      <Option key={routeId(t)} value={routeId(t)}>{t.name} · версия {t.version.revision}</Option>)}</OptionGroup>}
  </Select>
  {route.kind === 'question' && <Select className="flow-field project-choice" aria-label="Репозиторий"
    disabled={!sources || disabled} value={expired ? 'expired' : choice?.id ?? 'billing-api'}
    onChange={select}>
    {expired && <Option disabled value="expired">{choice.id} · Выберите версию</Option>}
    <Option disabled={!sources?.legacy} value="billing-api">billing-api · main</Option>
    {projects.map(({ item, availability }) => <Option key={item.id} value={item.id} disabled={availability !== 'available'}>
      {item.id} · {availability === 'available' ? item.defaultBranch : availability === 'internal' ? 'Код не покидает периметр' : 'Недоступен'}
    </Option>)}
  </Select>}</>
}

function CitationView({ generation, citation, archive, commit }: {
  generation: number; citation: Citation; archive?: string; commit?: string
}) {
  const [source, show] = useState<SourceExcerpt | null>()
  const fragment = useRef<HTMLPreElement>(null)
  useEffect(() => { if (source) fragment.current?.scrollIntoView({ block: 'nearest' }) }, [source])
  async function load() {
    if (source) return show(undefined)
    try { show(await window.flow!.chat.excerpt({ threadId: 'main', generation, citation, archive, commit })) }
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

/** What the person decided on a card, as the agent got it. A long list stays folded. */
function Decision({ text }: { text: string }) {
  const [first, ...rest] = text.replace(/^- /gm, '• ').split('\n')
  return rest.length < 6 ? <p>{[first, ...rest].join('\n')}</p> : <details><summary>{first}</summary><p>{rest.join('\n')}</p></details>
}

export function Transcript({ generation, messages, archive, session, waiting = [] }: {
  generation: number; messages: ChatMessage[]; archive?: string; /** The saved session, when its answers can go into the notes. */ session?: string
  /** Cards that stand below the words themselves: a link to the Inbox would name them twice. */ waiting?: string[]
}) {
  return messages.map((message, index) =>
    <article key={index} data-role={message.role}>
      <strong>{message.notice ? 'Поток' : message.decision ? 'Ваше решение' : message.role === 'user' ? 'Вы' : message.links?.some(item => item.kind === 'run') ? 'Поток' : 'Codex'}</strong>
      {message.decision || message.notice ? <Decision text={message.text} /> : message.role === 'user' ? <p>{message.text}</p> : <Markdown text={message.text} />}
      {message.commit && <small>Коммит · <code>{message.commit.slice(0, 10)}</code></small>}
      {message.references?.map(citation => <CitationView key={citation.file + citation.line} citation={citation} generation={generation} archive={archive} commit={message.commit} />)}
      {message.links?.map(item => item.kind === 'run' && <ChatRun key={item.runId} id={item.runId} archive={!!archive} />)}
      {message.links && <WorkflowLinks links={message.links.filter(item => item.kind !== 'decision' || !waiting.includes(item.cardId))} />}
      {session && message.role === 'assistant' && <KeepAnswer generation={generation} session={session} />}
    </article>)
}
