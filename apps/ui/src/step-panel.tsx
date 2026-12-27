import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, Field, Option, Rows, Select, Switch, Textarea } from '@flow/design-system'
import { closedAgentText, mailSource, removedStep, resultPlace, stepCatalog, type GraphIssue, type GraphNode, type RunDetail, type ServerCard, type StepInfo, type ToolAccess, type WorkflowDocument } from '@flow/shared'
import { useModels } from './chat-context'
import { ArrowBack, ArrowForward, Copy, Trash2 } from './icons'
import { StepResult } from './last-run'
import { blockStates, type BlockState } from './run-labels'
import { useOwnerGeneration } from './owner'
import { roleNames } from './setting-groups'
import { SidePanel } from './side-panel'
import { WaitFields } from './wait-fields'
import { stepIcon } from './workflow-canvas'

/** A field with its name and, under it, why the value does not fit. */
export function Setting({ label, issue, hint, children }: { label: string; issue?: string; hint?: ReactNode; children: ReactNode }) {
  return <div className="step-setting"><label><span>{label}</span>{children}</label>
    {issue ? <small role="alert">{issue}</small> : hint && <small>{hint}</small>}</div>
}

const roleHints = { analyst: 'Собирает данные и делает выводы.', reviewer: 'Проверяет чужую работу и возвращает замечания.', developer: 'Разбирается в технических вопросах. Код в процессе не меняет.' }
const signins = {
  saved: 'Вход, который вы сохранили во встроенном браузере. Если он истёк, во «Входящих» появится просьба войти.',
  account: 'Служебная запись из «Настройки → Computer Use». Пароль агент не видит.',
  person: 'Прогон подождёт, пока вы войдёте и нажмёте «Готово, продолжить».',
}
type Update = (step: GraphNode, mark?: string) => void
type FieldsProps = { step: GraphNode; graph: WorkflowDocument; issue: (field: string) => string | undefined; update?: Update; seal?: () => void }

function AgentFields({ step, graph, issue, update, seal }: FieldsProps & { step: Extract<GraphNode, { type: 'agent' }> }) {
  const models = useModels(true) ?? []
  const { role, model, prompt } = step.parameters
  const set = (parameters: Partial<typeof step.parameters>, mark?: string) => update?.({ ...step, parameters: { ...step.parameters, ...parameters } }, mark)
  /** The schema knows no empty list: an agent without servers has none in its settings (S8-06). */
  const choose = (next: string[]) => { const { servers, ...rest } = step.parameters; void servers; update?.({ ...step, parameters: next.length ? { ...rest, servers: next } : rest }) }
  const known = model === 'default' || models.some(item => item.id === model)
  return <>
    <Setting label="Инструкция" issue={issue('prompt')}>
      <Textarea rows={6} value={prompt} maxLength={2000} readOnly={!update} placeholder="Что сделать и каким должен быть ответ" data-first
        onChange={event => set({ prompt: event.target.value }, step.id + '.prompt')} onBlur={seal} />
    </Setting>
    <Setting label="Роль" hint={roleHints[role]}>
      <Select className="flow-field" value={role} disabled={!update} onChange={next => set({ role: next as typeof role })}>
        {Object.entries(roleNames).map(([id, name]) => <Option key={id} value={id}>{name}</Option>)}
      </Select>
    </Setting>
    <Setting label="Модель" issue={issue('model')}>
      <Select className="flow-field" value={model} disabled={!update} onChange={next => set({ model: next })}>
        <Option value="default">Как у роли</Option>
        {models.map(item => <Option key={item.id} value={item.id}>{item.name}</Option>)}
        {!known && <Option value={model}>{model}</Option>}
      </Select>
    </Setting>
    {mailSource(graph) || graph.deployment === 'team' ? step.parameters.servers && <Setting label="Серверы MCP" issue={issue('servers')} hint="На сервере команды агент работает без них.">
      <div className="step-servers"><span>{step.parameters.servers.join(', ')}</span>{update && <Button variant="text" onClick={() => choose([])}>Убрать</Button>}</div>
    </Setting> : <Servers {...{ step, graph }} issue={issue('servers')} choose={update && choose} />}
    {mailSource(graph) ? <p>{closedAgentText}</p> : <Tools role={role} />}
  </>
}
const maxServers = 8
/** The servers of the person this agent works with. The rights of their tools stay on the pages of the servers. */
function Servers({ step, graph, issue, choose }: Pick<FieldsProps, 'graph'> & { step: Extract<GraphNode, { type: 'agent' }>; issue?: string; choose?: (names: string[]) => void }) {
  const generation = useOwnerGeneration()
  const [cards, setCards] = useState<ServerCard[]>()
  useEffect(() => {
    const api = window.flow
    if (!api || generation === undefined) return setCards(undefined)
    let active = true
    const read = () => { api.mcp.list({ generation }).then(({ items }) => { if (active) setCards(items) }, () => { if (active) setCards(undefined) }) }
    const stop = api.on('mcp.changed', read)
    read()
    return () => { active = false; stop() }
  }, [generation])
  const { role, servers = [] } = step.parameters
  const fits = ({ roles, projects, workflows, origin }: ServerCard) => roles.includes(role) && (!projects.length || projects.includes(graph.project)) &&
    (!workflows.length || workflows.includes(graph.id)) && (origin.kind !== 'repo' || origin.key === graph.project)
  // A server of the repository of this project comes before one of the same name for every project.
  const found = new Map(cards?.filter(fits).sort((a, b) => Number(a.origin.kind === 'repo') - Number(b.origin.kind === 'repo')).map(card => [card.name, card]))
  const names = [...new Set([...servers, ...found.keys()])].sort()
  if (cards && !names.length) return <p>Чтобы агент работал с другими системами, <a href="#/extensions/mcp">добавьте сервер MCP</a>.</p>
  if (!names.length) return null
  return <div className="step-setting"><Rows title="Серверы MCP">{names.map(name => {
    const card = found.get(name), on = servers.includes(name)
    return <Switch key={name} label={card?.title ?? name} checked={on} disabled={!choose || !on && servers.length >= maxServers}
      hint={!cards ? undefined : !card ? 'Этому агенту он недоступен. Проверьте его в «Расширениях».' : card.status !== 'on' ? 'Сейчас не работает.' : undefined}
      onChange={next => choose?.(next ? [...servers, name] : servers.filter(item => item !== name))} />
  })}</Rows>
    {issue ? <small role="alert">{issue}</small> : <small>{servers.length >= maxServers ? 'Больше восьми серверов выбрать нельзя. ' : ''}<a href="#/extensions/mcp">Права инструментов</a></small>}
  </div>
}
/** What the agent may call without asking, or with a question, by the rights of its role. */
function Tools({ role }: { role: keyof typeof roleNames }) {
  const [tools, setTools] = useState<ToolAccess[]>()
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let active = true
    const read = () => { api.settings.access().then(value => { if (active) setTools(value.tools) }, () => { if (active) setTools(undefined) }) }
    const stop = api.on('settings.accessChanged', read)
    read()
    return () => { active = false; stop() }
  }, [])
  const own = tools?.filter(tool => tool.role === role && tool.effective !== 'deny') ?? []
  if (!own.length) return null
  return <details className="step-tools"><summary>Инструменты агента · {own.length}</summary>
    <ul>{own.map(tool => <li key={tool.name}>{tool.description}{tool.effective === 'ask' && ' · с вашего разрешения'}</li>)}</ul>
    <p>Их набор зависит от роли. <a href="#/settings?group=access">Изменить права ролей</a></p>
  </details>
}

/** Where graphIssues may stand inside «Ожидание». */
const waitIssues = ['url', 'panel', 'parameters', 'text', 'after', 'value', 'is', 'subject', 'rule', 'arguments', 'everyMinutes', 'timeoutMinutes']

function Fields({ step, graph, issue, update, seal }: FieldsProps) {
  switch (step.type) {
    case 'agent': return <AgentFields {...{ step, graph, issue, update, seal }} />
    case 'letters': {
      const set = (parameters: Partial<typeof step.parameters>) => update?.({ ...step, parameters: { ...step.parameters, ...parameters } })
      return <>
        <Setting label="Почта" hint={step.parameters.source === 'apple' ? 'В Apple Mail должна быть открыта папка «Входящие» рабочего ящика. Берутся только видимые строки списка.' :
          'Рабочий ящик Exchange через программу okno. Apple Mail можно закрыть.'}>
          <Select className="flow-field" value={step.parameters.source} disabled={!update} onChange={next => set({ source: next as typeof step.parameters.source })}>
            <Option value="apple">Apple Mail</Option><Option value="okno">Exchange через okno</Option>
          </Select>
        </Setting>
        <Setting label="Срок" hint="До 50 писем, не старше недели.">
          <Select className="flow-field" value={step.parameters.since} disabled={!update} onChange={next => set({ since: next as typeof step.parameters.since })}>
            <Option value="run">С прошлого прогона</Option><Option value="day">За последние сутки</Option>
          </Select>
        </Setting>
      </>
    }
    case 'browser': {
      const set = (parameters: Partial<typeof step.parameters>, mark?: string) => update?.({ ...step, parameters: { ...step.parameters, ...parameters } }, mark)
      const { url, task, signin } = step.parameters
      return <>
        <Setting label="Адрес сайта" issue={issue('url')}>
          <Field type="url" value={url} maxLength={2048} readOnly={!update} placeholder="https://" spellCheck={false} data-first
            onChange={event => set({ url: event.target.value }, step.id + '.url')} onBlur={seal} />
        </Setting>
        <Setting label="Задача" issue={issue('task')}>
          <Textarea rows={5} value={task} maxLength={2000} readOnly={!update} placeholder="Что найти или сделать на сайте"
            onChange={event => set({ task: event.target.value }, step.id + '.task')} onBlur={seal} />
        </Setting>
        <Setting label="Вход на сайт" hint={signins[signin]}>
          <Select className="flow-field" value={signin} disabled={!update} onChange={next => set({ signin: next as typeof signin })}>
            <Option value="saved">Сохранённый вход</Option><Option value="account">Служебная запись</Option><Option value="person">Каждый раз вхожу сам</Option>
          </Select>
        </Setting>
      </>
    }
    case 'draft': {
      const { channel } = step.parameters, place = resultPlace.safeParse(channel).data
      return <Setting label="Куда положить итог" hint={place === 'memory' ? 'Заметка попадёт в память процесса, когда вы примете её во «Входящих».' : undefined}>
        <Select className="flow-field" value={channel} disabled={!update} onChange={next => update?.({ ...step, parameters: { channel: next } })}>
          <Option value="run">Показать в прогоне</Option><Option value="memory">Показать и предложить в память</Option>
          {!place && <Option value={channel}>Черновик · {channel}</Option>}
        </Select>
      </Setting>
    }
    case 'collect': return <p>{step.parameters.source} · {step.parameters.connection} · {graph.project}</p>
    case 'wait': if ('subject' in step.parameters) return <WaitFields value={step.parameters} issue={waitIssues.map(issue).find(Boolean)}
      update={update && (parameters => update({ ...step, parameters }))} />
      return <p>{step.parameters.source} · {step.parameters.target} · до {step.parameters.timeoutMinutes} мин</p>
    default: return null
  }
}

export interface StepEdit {
  update: Update
  /** The person left the field: what is typed next is another step of the history. */
  seal: () => void
  shift: (id: string, by: -1 | 1) => void
  duplicate: (id: string) => void
  remove: (id: string) => void
  /** Why the block cannot go there; undefined when it can. */
  blocked: (id: string, by: -1 | 1) => string | undefined
}

/** One block: what it does, takes and gives, its settings, and how it ended last time. */
export function StepPanel({ step, graph, live, issues = [], edit, locked, check, run, here, close, info = stepCatalog[step.type], children }: {
  step: GraphNode; graph: WorkflowDocument; live: boolean; issues?: GraphIssue[]; edit?: StepEdit
  /** Why nothing here can be changed. */
  locked?: ReactNode
  /** What the block answered in the check of this draft. */
  check?: { status: BlockState; summary?: string }
  run?: RunDetail | null
  /** The panel stands on the page of this run, not of the process. */
  here?: boolean; close: () => void
  /** The words of a built-in block, which does more than its kind says. */
  info?: StepInfo
  /** In place of the settings of a block that has none of its own. */
  children?: ReactNode
}) {
  const Icon = stepIcon(step.type)
  const issue = (field: string) => issues.find(item => item.node === step.id && item.field === field)?.text
  const body = useRef<HTMLDivElement>(null)
  // An edit makes the check outdated, but its answer stays while the panel is open: the fields under it must not jump away from the person typing.
  const [last, keep] = useState(check)
  if (check && check !== last) keep(check)
  // A new block starts with its empty field.
  const empty = issues.some(item => item.node === step.id)
  useEffect(() => {
    const field = body.current?.querySelector<HTMLInputElement>('[data-first]')
    if (empty && field && !field.value && !field.readOnly) field.focus()
    // Only when the panel opens for a block.
  }, [step.id])
  const earlier = edit?.blocked(step.id, -1), later = edit?.blocked(step.id, 1)
  const result = run ? <StepResult run={run} node={step.id} here={here} /> :
    run === null && !last && <p>Блок ещё не работал. Его ответ появится здесь после первого прогона.</p>
  return <SidePanel title={info.title} icon={<span className="workflow-tile-icon"><Icon size={20} /></span>} close={close} actions={edit && <>
    <Button variant="icon" aria-label="Раньше" title={earlier ?? 'Раньше (⌥←)'} disabled={!!earlier} onClick={() => edit.shift(step.id, -1)}><ArrowBack size={20} /></Button>
    <Button variant="icon" aria-label="Позже" title={later ?? 'Позже (⌥→)'} disabled={!!later} onClick={() => edit.shift(step.id, 1)}><ArrowForward size={20} /></Button>
    <Button variant="icon" aria-label="Дублировать блок" title="Дублировать блок (⌘D)" onClick={() => edit.duplicate(step.id)}><Copy size={20} /></Button>
    <Button variant="icon" aria-label="Удалить блок" title="Удалить блок (⌫)" onClick={() => edit.remove(step.id)}><Trash2 size={20} /></Button>
  </>}>
    <div className="step-panel" ref={body}>
      <p>{info.does}</p>
      {removedStep(step, live) && <p role="alert">{info.retired}</p>}
      <dl>
        <div><dt>Получает</dt><dd>{info.takes}</dd></div>
        <div><dt>Отдаёт</dt><dd>{info.gives}</dd></div>
        {info.asks && !(step.type === 'agent' && mailSource(graph)) && <div><dt>Спросит вас</dt><dd>{info.asks}</dd></div>}
      </dl>
      {last && <section className="step-result" aria-label="Ответ в проверке">
        <h3>{check ? 'Ответ в проверке' : 'Ответ в прошлой проверке'}</h3><p data-state={last.status}>{blockStates[last.status]}</p>
        {last.summary && <div className="step-answer" tabIndex={0}>{last.summary}</div>}
        <small>{info.test}</small>
      </section>}
      {!edit && result}
      <section className="step-settings" aria-label="Настройки блока">
        <h3>Настройки</h3>
        {locked && <div className="step-locked">{locked}</div>}
        {children ?? <>
          <Setting label="Название" issue={issue('name')}>
            <Field value={step.name} maxLength={100} readOnly={!edit} onChange={event => edit?.update({ ...step, name: event.target.value }, step.id + '.name')} onBlur={edit?.seal} />
          </Setting>
          <Fields {...{ step, graph, issue }} update={edit?.update} seal={edit?.seal} />
        </>}
      </section>
      {edit && result}
    </div>
  </SidePanel>
}
