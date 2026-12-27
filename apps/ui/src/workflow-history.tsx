import { useEffect, useState } from 'react'
import { Button, Empty, ListDetail } from '@flow/design-system'
import { describeGraphChanges, type RunSummary, type VersionedWorkflow, type WorkflowRecord } from '@flow/shared'
import { states } from './run-labels'
import { workflowLink } from './routes'
import { triggerText } from './trigger-text'

const actors = { file: 'из файла', user: 'вы', thread: 'Codex', system: '«Поток»' }
const status = { active: 'Опубликована', inactive: 'Снята', archived: 'В архиве', draft: '' }
const moment = (value: string) => new Date(value).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

export function Versions({ record, restore, disabled }: { record: WorkflowRecord; restore: (revision: number) => void; disabled: boolean }) {
  const [choice, setChoice] = useState<number>()
  const [snapshot, setSnapshot] = useState<VersionedWorkflow>()
  const [failed, setFailed] = useState(false)
  const current = record.draft ?? record.published
  const revision = choice ?? record.changes[0]?.revision
  // Saves of one session keep the number of a version and change its content.
  const digest = record.changes.find(item => item.revision === revision)?.digest
  useEffect(() => {
    setFailed(false)
    if (!revision) return
    let active = true
    window.flow?.workflows.version({ id: record.id, revision }).then(value => { if (active) setSnapshot(value) }, () => { if (active) setFailed(true) })
    return () => { active = false }
  }, [record.id, revision, digest])
  if (!record.changes.length) return <Empty>Сохранённых версий пока нет.</Empty>
  const shown = snapshot?.revision === revision ? snapshot : undefined
  const same = !!shown && shown.digest === current?.digest
  const compare = current && shown && !same ? describeGraphChanges(shown.graph, current.graph) : []
  return <ListDetail label="Версии" selected={String(revision)} onSelect={id => setChoice(Number(id))} items={record.changes.map(item => ({
    id: String(item.revision), label: 'Версия ' + item.revision, state: status[item.status] ? <small>{status[item.status]}</small> : undefined,
    note: moment(item.time) + ' · ' + actors[item.actor.by] }))}>
    {failed ? <p role="alert">Не удалось прочитать эту версию.</p> : shown && <>
      <h3>Версия {revision}</h3>
      <p>{record.changes.find(item => item.revision === revision)?.summary}</p>
      <ol className="version-steps"><li><strong>Запуск</strong><span>{triggerText(shown.graph.trigger)}</span></li>
        {shown.graph.nodes.map(node => <li key={node.id}><strong>{node.name}</strong>
          {node.type === 'agent' ? <span>{node.parameters.prompt}</span> : node.type === 'browser' && <span>{node.parameters.url} — {node.parameters.task}</span>}</li>)}</ol>
      {same ? <p>Это нынешняя версия.</p> : <>
        {compare.length > 0 && <><h3>Что с тех пор изменилось</h3><ul>{compare.map((item, i) => <li key={i}>{item}</li>)}</ul></>}
        <div><Button variant="tonal" disabled={disabled} onClick={() => restore(shown.revision)}>Вернуть эту версию</Button></div>
      </>}
    </>}
  </ListDetail>
}

export function WorkflowRuns({ id }: { id: string }) {
  const [runs, setRuns] = useState<RunSummary[]>()
  const [error, setError] = useState(false)
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let seq = 0
    const refresh = () => {
      const ticket = ++seq
      api.runs.recent({ workflowId: id, limit: 50 }).then(items => {
        if (ticket === seq) { setRuns(items); setError(false) }
      }, () => { if (ticket === seq) setError(true) })
    }
    const off = api.on('runs.changed', item => { if (item.workflowId === id) refresh() })
    refresh()
    return () => { ++seq; off() }
  }, [id])
  if (error) return <p role="alert">Не удалось загрузить прогоны.</p>
  if (!runs?.length) return <Empty>{runs ? 'Прогонов ещё не было. Они появятся здесь после первого запуска.' : 'Загружаем прогоны…'}</Empty>
  return <ul className="process-rows" aria-label="Прогоны процесса">{runs.map(item => <li key={item.id}><a href={workflowLink(id, item.id)}>
    <span><strong>{moment(item.createdAt)}</strong><small>{item.event.title}{item.version ? ' · Версия ' + item.version.revision : ''}</small></span>
    <span data-run={item.status}>{states[item.status]}</span></a></li>)}</ul>
}
