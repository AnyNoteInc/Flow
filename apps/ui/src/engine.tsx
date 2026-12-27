import {FollowMessage} from './comm-watch'
import {commHref,type CommData} from './comm-data'
import { UsedMemory } from './used-memory'
import { Remember } from './memory-review'
import { names, states } from './run-labels'
import { useEffect, useRef, useState } from 'react'
import { Button, Card, Chip } from '@flow/design-system'
import { useEngine } from './engine-status'
import { WorkflowShelf } from './workflow-shelf'
import { workflowLink } from './routes'
import { Sample } from './sample'
import { mailSource, type RunDetail, type RunSummary, type StepKind, type WorkflowDocument } from '@flow/shared'
import { Logs } from './logs'
import { DeliveryResult } from './delivery'
import { AgentScreen } from './agent-screen'
import { ArrowRight, CheckCircle2, CircleDashed, Spline, Square } from './icons'
import './processes.css'

const labels = {
  starting: 'Запускается',
  ready: 'Готов',
  recovering: 'Перезапускается',
  failed: 'Ошибка',
  unavailable: 'Не подключён',
  stopped: 'Остановлен',
}
const issues = {
  component: 'Компонент n8n не установлен или не прошёл проверку. Проверьте сборку «Потока».',
  storage: 'Проверьте доступ «Потока» к системному хранилищу ключей.',
  health: 'Движок перестал отвечать. Проверьте журнал сеанса.',
  profile: 'Нельзя открыть локальную папку движка. Проверьте её содержимое и права.',
  boot: 'Не удалось запустить локальный процесс. Подробности доступны в журнале сеанса.',
}

export function EnginePanel({ status, failed }: ReturnType<typeof useEngine>) {
  return (
    <Card className="config engine-panel">
      <header>
        <h2><Spline />Движок процессов</h2>
        <Chip role="status" data-state={status?.state}>{status ? labels[status.state] :
          !window.flow ? 'Предпросмотр' : failed ? 'Нет связи' : 'Проверяем…'}</Chip>
      </header>
      {status ? <>
        <p>n8n {status.version} · Слотов для одновременного запуска — {status.slots}</p>
        {status.state === 'recovering' ? <p>Восстанавливаем локальное соединение.</p> :
          status.reason && <p>{issues[status.reason]}</p>}
      </> : <p>{failed ? 'Не удалось прочитать состояние движка.' :
        window.flow ? 'Проверяем подключение…' : 'Запуск доступен в настольном приложении.'}</p>}
    </Card>
  )
}

const time = (value: string) => new Date(value).toLocaleTimeString('ru-RU')
function Badge({ status }: { status: RunSummary['status'] }) {
  return <Chip data-run={status}>{states[status]}</Chip>
}

function useHistory(requested?: string) {
  const [list, setList] = useState<RunSummary[]>([])
  const [selected, select] = useState<string | undefined>(requested)
  useEffect(() => { select(requested) }, [requested])
  const [detail, setDetail] = useState<RunDetail>()
  const [listFailed, setListFailed] = useState(false)
  const [detailFailed, setDetailFailed] = useState<string>()
  const [attempt, setAttempt] = useState(0)
  const current = selected ?? list[0]?.id

  useEffect(() => {
    const api = window.flow
    if (!api) return
    let pending = 0
    const refresh = () => {
      const token = ++pending
      api.runs.list().then(runs => {
        if (token === pending) { setList(runs); setListFailed(false) }
      }, () => { if (token === pending) setListFailed(true) })
    }
    const stop = api.on('runs.changed', refresh)
    refresh()
    return () => { pending++; stop() }
  }, [attempt])
  useEffect(() => {
    const api = window.flow
    if (!api || !current) return
    let pending = 0
    const refresh = () => {
      const token = ++pending
      api.runs.get(current).then(run => {
        if (token === pending) { setDetail(run); setDetailFailed(undefined) }
      }, () => { if (token === pending) { setDetail(undefined); setDetailFailed(current) } })
    }
    const steps = api.on('run.step', event => { if (event.runId === current) refresh() })
    const changes = api.on('runs.changed', run => { if (run.id === current) refresh() })
    refresh()
    return () => { pending++; steps(); changes() }
  }, [current, attempt])

  return { list, current, select, detail: detail?.id === current ? detail : undefined,
    listFailed, detailFailed: !!current && current === detailFailed, retry: () => setAttempt(n => n + 1) }
}

/** The version a run works by: its blocks have the names the person gave them. Null until it is read, and when there is none. */
function useRunGraph(run?: RunDetail) {
  const [graph, setGraph] = useState<WorkflowDocument | null>(null)
  const id = run?.workflowId, revision = run?.version?.revision
  useEffect(() => {
    let active = true
    setGraph(null)
    if (id && revision) window.flow?.workflows.version({ id, revision }).then(item => { if (active) setGraph(item.graph) }, () => { /* The kinds of the steps stay. */ })
    return () => { active = false }
  }, [id, revision])
  return graph
}

interface ProcessProps { conversations:CommData;replay: boolean; live?: boolean; selected?: string; log?: boolean; step?: string
  /** Only the list of runs and the chosen one, without the shelf of processes. */
  history?: boolean }
export function Processes({ conversations,replay, live = false, selected, log, step: target, history = false }: ProcessProps) {
  const engine = useEngine()
  const { list, current, select, detail, listFailed, detailFailed, retry } = useHistory(selected)
  const graph = useRunGraph(detail)
  // The history of a process that reads letters holds only neutral lines (S8-11): there is nothing in them to remember.
  const letters = !!graph && !!mailSource(graph)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState(false)
  useEffect(() => { setError(false) }, [current])
  async function change(cancel?: RunDetail) {
    if (!window.flow) return
    setPending(true)
    setError(false)
    try {
      if (cancel) await window.flow.runs.control({ kind: 'cancel', runId: cancel.id, revision: cancel.controlRevision })
      else {
        await window.flow.runs.start({ workflowId: 'engine-check' })
        window.location.hash = '#/processes/runs'
      }
    } catch { setError(true) } finally { setPending(false) }
  }
  const focused = !!selected
  const journal = focused && !!log
  const screen = focused && detail && (!journal || detail.status === 'running')
  const highlight = useRef<HTMLLIElement>(null)
  const stepExists = detail?.steps.some(step => step.id === target)
  useEffect(() => {
    if (stepExists && !journal) highlight.current?.scrollIntoView({ block: 'nearest' })
  }, [target, stepExists, journal])
  const selectRun = (run: RunSummary) => {
    if (run.workflowId !== 'engine-check') window.location.hash = '#/processes?run=' + run.id
    else select(run.id)
  }
  return <>
    {focused ? <div className="run-path">
      <a href="#/processes/runs">Все прогоны</a><ArrowRight size={17} />
      <span>{detail?.version ? detail.workflowId + ' · Версия ' + detail.version.revision :
        detail?.workflowId === 'sentry-fix' ? 'Разбор ошибок' : 'Проверка движка'}</span>
      {detail?.event.issue && <Chip>{detail.event.issue.shortId}</Chip>}
    </div> : !history && <>
      {(replay || live) && <WorkflowShelf live={live} />}
      {replay && <Sample full />}
      <div className="process-overview">
      <Card className="process-start">
        <div>
          <h2>Проверка движка</h2>
          <p>{replay || live ? 'Тестовый процесс проверит очередь и связь с n8n. Внешние сервисы не используются.' :
            'Проверка запуска доступна в тестовом режиме.'}</p>
        </div>
        {(replay || live) && <Button variant="tonal" onClick={() => void change()} disabled={pending || engine.status?.state !== 'ready'}>
          Запустить проверку <ArrowRight size={18} />
        </Button>}
      </Card>
      <EnginePanel {...engine} />
    </div></>}
    {(focused || history) && (listFailed || detailFailed) && <div className="process-error" role="alert">
      {listFailed && <p>Не удалось прочитать историю прогонов.</p>}
      {detailFailed && <p>Не удалось загрузить выбранный прогон.</p>}
      <Button onClick={retry}>Повторить</Button>
    </div>}
    {error && <p className="process-error" role="alert">Не удалось изменить состояние прогона. Проверьте подключение движка.</p>}
    {(focused || history) && <div className="process-workspace" data-focused={focused} data-journal={journal && !screen}>
      {!focused && <Card className="run-list">
        <h2>История прогонов</h2>
        {!list.length && <p>История появится после первого запуска.</p>}
        {list.map(run => <button key={run.id} aria-pressed={run.id === current} onClick={() => selectRun(run)}>
          <span>{run.event.issue && run.event.issue.shortId + ' · '}{run.event.title}</span>
          <span><time dateTime={run.createdAt}>{time(run.createdAt)}</time><Badge status={run.status} /></span>
        </button>)}
      </Card>}
      {detail ? <Card className="run-detail">
        <header>
          <div><h2>{detail.event.title}</h2><Badge status={detail.status} /></div>
          {['queued', 'running', 'waiting'].includes(detail.status) &&
            <Button disabled={pending} onClick={() => void change(detail)} variant="text"><Square size={18} />Остановить</Button>}
        </header>
        <p>{({ sentry: 'Sentry', jira: 'Jira', gitlab: 'GitLab', manual: 'Вручную', schedule: 'По расписанию', chat: 'Из чата',
          watch: 'Наблюдение', mail: 'Почта', telegram: 'Telegram', mattermost: 'Mattermost' })[detail.event.source]} · {time(detail.createdAt)} · Приоритет {detail.priority}</p>
        {conversations.rows.filter(row=>row.runId===detail.id || row.id===detail.conversationId).map(row=><div key={row.id}>
          <a className="run-link" href={commHref(row.id)}>Открыть беседу · {row.subject}</a>
          <FollowMessage row={row} data={conversations.watches}/>
        </div>)}
        <nav className="run-tabs" aria-label="Прогон">
          {detail.workflowId !== 'engine-check' && <a href={workflowLink(detail.workflowId, detail.id) + (detail.workflowId === 'mail-digest' && detail.event.project === 'mail' ? '&template=1' : '')}>Схема</a>}
          <a href={'#/processes?run=' + detail.id} aria-current={!journal ? 'page' : undefined}>Шаги</a>
          <a href={'#/processes?run=' + detail.id + '&tab=log'} aria-current={journal ? 'page' : undefined}>Журнал</a>
        </nav>
        {(replay || live) && <UsedMemory key={detail.id} run={detail.id} />}
        {journal ? <Logs key={detail.id} run={detail.id} finished={!!detail.finishedAt} /> : <>
        {detail.delivery && <DeliveryResult result={detail.delivery} source={detail.id} />}
        {focused && detail.workflowId === 'sentry-fix' && <ProcessPath detail={detail} />}
        <ol className="run-steps">
          {detail.steps.map(step => <li key={step.id} data-step={step.status}
            ref={step.id === target ? highlight : undefined} aria-current={step.id === target ? 'step' : undefined}>
            {step.status === 'completed' ? <CheckCircle2 size={22} /> : <CircleDashed size={22} />}
            <div><strong>{detail.workflowId === 'mail-digest' && step.nodeId === 'save' ? 'Запись в память' :
              detail.workflowId === 'mail-digest' && step.nodeId === 'move' ? 'Перенос в корзину' : graph?.nodes.find(node => node.id === step.nodeId)?.name ?? names[step.kind]}</strong>
              {step.summary && <p>{step.summary}</p>}
              {step.status === 'completed' && step.summary && <FullResult run={detail.id} step={step.id} summary={step.summary} />}
              {(replay || live) && !letters && step.status === 'completed' && step.summary && <Remember origin={{ kind: 'step', step: step.id, run: detail.id }} text={step.summary} />}
            </div>
            <time dateTime={step.startedAt}>{time(step.startedAt)}</time>
            <Badge status={step.status} />
          </li>)}
        </ol>
        </>}
      </Card> : <Card className="empty">
        <div className="empty-art"><Spline size={44} /></div>
        <h2>{focused ? detailFailed ? 'Прогон недоступен' : 'Загружаем прогон…' : 'Пока нет прогонов'}</h2>
        {!focused && <p>Здесь будут видны шаги, время выполнения и результат.</p>}
      </Card>}
      {screen && detail && detail.workflowId === 'sentry-fix' && <AgentScreen run={detail} key={detail.id} />}
    </div>}
  </>
}


/** S8-11: the run keeps the first 500 characters of an answer, and the core hands out the whole on request. */
function FullResult({ run, step, summary }: { run: string; step: string; summary: string }) {
  const [text, setText] = useState<string | null>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true
    setFailed(false)
    window.flow?.runs.output({ runId: run, stepId: step }).then(value => { if (active) setText(value) }, () => { if (active) setFailed(true) })
    return () => { active = false }
  }, [run, step])
  if (failed) return <p role="alert">Не удалось прочитать результат целиком.</p>
  return text && text !== summary ? <details><summary>Результат целиком</summary><p className="step-output">{text}</p></details> : null
}

const stages: { label: string; group: StepKind[] }[] = [
  { label: 'Sentry', group: ['dispatch', 'checkout'] },
  { label: 'Код', group: ['develop'] },
  { label: 'Ревью', group: ['review'] },
  { label: 'Браузер', group: ['permission', 'verify'] },
  { label: 'Решение', group: ['approval', 'decision'] },
  { label: 'Итог', group: ['publish', 'draft', 'cleanup'] },
]
function ProcessPath({ detail }: { detail: RunDetail }) {
  if (detail.workflowId !== 'sentry-fix') return null
  const last = detail.steps.at(-1)
  const index = stages.findIndex(stage => last && stage.group.includes(last.kind))
  return <div className="run-path-view">
    <ol aria-label="Этапы разбора ошибки">
      {stages.map(({ label, group }, i) => {
        const done = (i < index || (detail.status === 'completed' && i === index)) &&
          detail.steps.some(step => group.includes(step.kind) && step.status === 'completed')
        const skipped = label === 'Браузер' && detail.steps.some(step =>
          step.kind === 'verify' && step.summary?.includes('пропущена'))
        return <li key={label} aria-current={i === index && !done ? 'step' : undefined}
          data-status={done ? skipped ? 'skipped' : 'done' : undefined}>
          <span>{done && !skipped ? <CheckCircle2 size={20} /> : skipped ? '–' : i + 1}</span>{label}
        </li>
      })}
    </ol>
  </div>
}
