import { useEffect, useMemo, useState } from 'react'
import { Button, Empty, Notice } from '@flow/design-system'
import { sameRevision, type RunDetail, type TemplateTopology, type VersionedWorkflow, type WorkflowRecord } from '@flow/shared'
import { Square } from './icons'
import { runStates, runTitle } from './last-run'
import type { BlockState } from './run-labels'
import { SidePanel } from './side-panel'
import { StartPanel } from './start-panel'
import { StepPanel } from './step-panel'
import { startTile, TemplateCanvas, WorkflowCanvas } from './workflow-canvas'
import { WorkflowEditor } from './workflow-editor'
import { WorkflowFrame } from './workflow-frame'
import { Versions, WorkflowRuns } from './workflow-history'
import { recordedStep } from './workflow-status'
import { useGeneration } from './owner'
import { workflowLink } from './routes'
import './workflow.css'

type View = { template: TemplateTopology; run?: RunDetail } | { version: VersionedWorkflow; run: RunDetail } | { record: WorkflowRecord }

async function loadView(api: NonNullable<Window['flow']>, id: string, runId: string | null): Promise<View> {
  const run = runId ? await api.runs.get(runId) : undefined
  if (run && run.workflowId !== id) throw new Error('Unexpected workflow')
  if (id === 'sentry-fix') {
    const template = await api.workflows.builtin()
    if (!template.length) throw new Error('Unavailable')
    return { template, run }
  }
  if (!run) return { record: await api.workflows.get(id) }
  if (!run.version) throw new Error('Unversioned run')
  const version = await api.workflows.version({ id, revision: run.version.revision })
  if (!sameRevision(version, run.version)) throw new Error('Version mismatch')
  return { version, run }
}

/** The page of a process: its editor, one of its runs, or a built-in process to read. `block`: what is open beside the canvas at first. */
export function WorkflowPage({ id, run, scope, live = false, block = '' }: { id: string; run: string | null; scope?: number; live?: boolean; block?: string }) {
  const [view, setView] = useState<View>()
  const [failed, setFailed] = useState(false)
  const [attempt, retry] = useState(0)
  // Another account may have signed in: the record tells whose unfinished edits are on the page.
  const session = useGeneration()
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let seq = 0
    const reload = () => {
      const ticket = ++seq
      loadView(api, id, run).then(next => { if (ticket === seq) { setView(next); setFailed(false) } }, () => { if (ticket === seq) setFailed(true) })
    }
    const stops = run ? [api.on('runs.changed', row => { if (row.id === run) reload() }), api.on('run.step', row => { if (row.runId === run) reload() })] :
      [api.on('workflows.changed', row => { if (row.id === id) reload() })]
    reload()
    return () => { ++seq; stops.forEach(stop => stop()) }
  }, [id, run, attempt, session])
  if (!view) return <WorkflowFrame title={<h1>Процесс</h1>}>{failed ?
    <Empty action={<Button onClick={() => retry(value => value + 1)}>Повторить</Button>}>Не удалось открыть процесс.</Empty> : <Empty>Открываем процесс…</Empty>}</WorkflowFrame>
  if ('template' in view) return <TemplateView {...view} scope={scope} />
  if ('version' in view) return <RunView {...view} live={live} />
  const { record } = view, shown = record.draft ?? record.published
  return shown ? <WorkflowEditor key={[record.person, record.damagedDraft].join()} {...{ record, shown, scope, live }} start={block === 'start' ? startTile : block} /> : <DamagedView record={record} />
}

/** A run on the canvas: what every block answered, as it happens. */
function RunView({ version, run, live }: { version: VersionedWorkflow; run: RunDetail; live: boolean }) {
  const { graph } = version
  const [selected, pick] = useState('')
  const states = useMemo(() => runStates(run), [run])
  const step = graph.nodes.find(node => node.id === selected)
  const close = () => pick('')
  return <WorkflowFrame back={workflowLink(graph.id)} title={<h1>{graph.name}</h1>} status={'Прогон ' + runTitle(run)}
    actions={<RunActions run={run} />}>
    <WorkflowCanvas {...{ graph, live, selected, pick, states }} />
    {selected === startTile ? <StartPanel trigger={graph.trigger} live={live} close={close} /> :
      step && <StepPanel key={step.id} {...{ step, graph, live, run, close }} here locked={'Так блок был настроен в версии ' + version.revision + '.'} />}
  </WorkflowFrame>
}
export function RunActions({ run }: { run: RunDetail }) {
  const [failed, setFailed] = useState(false)
  const [busy, wait] = useState(false)
  if (!['queued', 'running', 'waiting'].includes(run.status)) return <a className="flow-button" data-variant="text" href={'#/processes?run=' + run.id}>Шаги и журнал</a>
  async function stop() {
    wait(true)
    try { await window.flow?.runs.control({ kind: 'cancel', runId: run.id, revision: run.controlRevision }); setFailed(false) } catch { setFailed(true) } finally { wait(false) }
  }
  return <>{failed && <p role="alert">Не удалось остановить прогон.</p>}
    {run.status === 'waiting' && <a className="flow-button" data-variant="tonal" href="#/inbox">Открыть «Входящие»</a>}
    <a className="flow-button" data-variant="text" href={'#/processes?run=' + run.id}>Шаги и журнал</a>
    <Button disabled={busy} onClick={() => void stop()}><Square size={18} />Остановить</Button></>
}

function TemplateView({ template, run, scope }: { template: TemplateTopology; run?: RunDetail; scope?: number }) {
  const [tab, setTab] = useState<'graph' | 'runs'>('graph')
  const [selected, pick] = useState('')
  const states = useMemo(() => run && new Map<string, BlockState>(template.flatMap(({ id }) => { const step = recordedStep(run.steps, id, false); return step ? [[id, step.status]] : [] })), [run, template])
  const step = template.find(item => item.id === selected)
  return <WorkflowFrame title={<h1>Разбор ошибок</h1>} status={run ? 'Прогон ' + runTitle(run) : 'Встроенный процесс, изменить его нельзя'} actions={run && <RunActions run={run} />}
    {...!run && { tabs: ['graph', 'runs'] as const, tab, onTab: next => setTab(next as typeof tab) }}>
    {tab === 'runs' ? <WorkflowRuns key={scope} id="sentry-fix" /> : <>
      <TemplateCanvas {...{ template, selected, pick, states }} />
      {step && <SidePanel title={step.name} close={() => pick('')}><div className="step-panel">
        <p>Блок встроенного процесса «Разбор ошибок».</p>
        {step.next.length > 0 && <><h3>Дальше</h3>{step.next.map(id => <Button key={id} variant="text" onClick={() => pick(id)}>{template.find(item => item.id === id)?.name}</Button>)}</>}
      </div></SidePanel>}
    </>}
  </WorkflowFrame>
}

function DamagedView({ record }: { record: WorkflowRecord }) {
  const [failed, setFailed] = useState(false)
  return <WorkflowFrame title={<h1>{record.id}</h1>} notices={<Notice kind="error">{failed ? 'Не удалось вернуть эту версию.' : 'Файл процесса повреждён. Верните одну из сохранённых версий.'}</Notice>}>
    <div className="workflow-list"><Versions record={record} disabled={record.applied?.status === 'archived'} restore={revision => {
      window.flow?.workflows.restore({ id: record.id, revision, expected: null, damagedDraft: record.damagedDraft }).then(() => setFailed(false), () => setFailed(true))
    }} /></div>
  </WorkflowFrame>
}
