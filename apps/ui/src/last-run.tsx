import { useEffect, useState } from 'react'
import type { RunDetail, RunStep } from '@flow/shared'
import { blockStates, states, type BlockState } from './run-labels'
import { recordedStep } from './workflow-status'
import { workflowLink } from './routes'

/** The newest run of a process, kept fresh while it works. Null when there is none, undefined until it is read. */
export function useLastRun(workflowId: string) {
  const [run, setRun] = useState<RunDetail | null>()
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let ticket = 0, current: string | undefined
    const refresh = () => {
      const mine = ++ticket
      api.runs.recent({ workflowId, limit: 1 }).then(async ([last]) => {
        const detail = last ? await api.runs.get(last.id) : null
        if (mine === ticket) { current = last?.id; setRun(detail) }
      }).catch(() => { if (mine === ticket) setRun(null) })
    }
    const stops = [api.on('runs.changed', item => { if (item.workflowId === workflowId) refresh() }),
      api.on('run.step', item => { if (item.runId === current) refresh() })]
    refresh()
    return () => { ticket++; stops.forEach(stop => stop()) }
  }, [workflowId])
  return run
}
export function runStates(run?: RunDetail | null): ReadonlyMap<string, BlockState> | undefined {
  return run ? new Map(run.steps.flatMap(step => step.nodeId ? [[step.nodeId, step.status]] : [])) : undefined
}
/** The whole answer of a step: the run itself shows only its first 500 characters (S8-11). */
export function useOutput(step?: Pick<RunStep, 'id' | 'runId' | 'status'>) {
  const [output, setOutput] = useState<{ step: string; text: string | null; failed?: boolean }>()
  const { id, runId, status } = step ?? {}
  useEffect(() => {
    if (!id || !runId || status !== 'completed') return
    let active = true
    window.flow?.runs.output({ runId, stepId: id }).then(text => { if (active) setOutput({ step: id, text }) },
      () => { if (active) setOutput({ step: id, text: null, failed: true }) })
    return () => { active = false }
  }, [id, runId, status])
  return output?.step === id ? output : undefined
}

const moment = (value: string) => new Date(value).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
function lasted({ startedAt, finishedAt }: Pick<RunStep, 'startedAt' | 'finishedAt'>) {
  const seconds = finishedAt ? Math.round((Date.parse(finishedAt) - Date.parse(startedAt)) / 1000) : 0
  return seconds < 1 ? '' : seconds < 60 ? seconds + ' с' : Math.round(seconds / 60) + ' мин'
}
export function runTitle(run: RunDetail) { return moment(run.createdAt) + ' · ' + states[run.status] }

/** What the block did in a run. The text comes from a model or a page, so it is shown as plain text. */
export function StepResult({ run, node, here }: { run: RunDetail; node: string; here?: boolean }) {
  const title = here ? 'Ответ в этом прогоне' : 'Последний прогон'
  const step = recordedStep(run.steps, node, true)
  const output = useOutput(step)
  const finished = !['queued', 'running', 'waiting'].includes(run.status)
  return <section className="step-result" aria-label={title}>
    <header><h3>{title}</h3>{!here && <a href={workflowLink(run.workflowId, run.id)}>{moment(run.createdAt)}</a>}</header>
    {step ? <>
      <p data-state={step.status}>{[blockStates[step.status], lasted(step), step.model !== 'default' && step.model].filter(Boolean).join(' · ')}</p>
      {(output?.text ?? step.summary) && <div className="step-answer" tabIndex={0}>{output?.text ?? step.summary}</div>}
      {output?.failed && <p role="alert">Не удалось прочитать ответ целиком. Показано его начало.</p>}
    </> : <p>{finished ? 'До этого блока прогон не дошёл.' : 'Очередь блока ещё не наступила.'}</p>}
  </section>
}
