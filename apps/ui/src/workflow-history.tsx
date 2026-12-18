import { useEffect, useState } from 'react'
import { Button, Card, Chip } from '@flow/design-system'
import { describeGraphChanges, type RunSummary, type VersionedWorkflow, type WorkflowRecord } from '@flow/shared'
import { workflowLink } from './workflow-shelf'
import { stateNames } from './workflow-canvas'

const actors = { file: 'Из файла', user: 'Вы', thread: 'Codex', system: 'Система' }
const status = { active: 'Активен', inactive: 'Снят', archived: 'В архиве', draft: 'Черновик' }

export function Versions({ record, restore, disabled }: {
  record: WorkflowRecord
  restore: (revision: number) => void
  disabled: boolean
}) {
  const [choice, setChoice] = useState<number>()
  const [snapshot, setSnapshot] = useState<VersionedWorkflow>()
  const [failed, setFailed] = useState(false)
  const revision = choice ?? (record.changes[1] ?? record.changes[0])?.revision
  useEffect(() => {
    setFailed(false)
    setSnapshot(undefined)
    if (!revision) return
    let active = true
    window.flow?.workflows.version({ id: record.id, revision }).then(value => {
      if (active) setSnapshot(value)
    }, () => { if (active) setFailed(true) })
    return () => { active = false }
  }, [record.id, revision])
  const current = record.draft ?? record.published
  const compare = current && snapshot ? describeGraphChanges(snapshot.graph, current.graph) : []
  return <div className="workflow-layout">
    <Card className="workflow-versions">
      <h3>История изменений</h3>
      {!record.changes.length && <p>Сохранённых версий пока нет.</p>}
      {record.changes.map(item => <button key={item.revision} aria-pressed={item.revision === revision}
        onClick={() => setChoice(item.revision)}>
        <strong>Версия {item.revision} · {status[item.status]}</strong>
        <span>{item.summary}</span>
        <small>{actors[item.actor.by]} · {item.actor.tool} · {new Date(item.time).toLocaleString('ru-RU')}</small>
      </button>)}
    </Card>
    {failed && <p role="alert">Не удалось прочитать сохранённую версию.</p>}
    {snapshot?.revision === revision && snapshot && <Card className="workflow-inspector">
      <h3>Версия {revision}{current ? ' → ' + current.revision : ''}</h3>
      <p>{snapshot.graph.name} · {snapshot.graph.project}</p>
      {current && (compare.length ? <ul>{compare.map((item, i) => <li key={i}>{item}</li>)}</ul> : <p>Различий нет.</p>)}
      {snapshot.graph.nodes.map(node => node.type === 'agent' ? <details key={node.id}>
        <summary>{node.name} · {node.parameters.model}</summary><p>{node.parameters.prompt}</p>
      </details> : null)}
      {record.damagedDraft && <p>Повреждённый файл будет заменён выбранной версией.</p>}
      <Button variant="tonal" disabled={disabled || record.draft?.digest === snapshot.digest}
        onClick={() => restore(snapshot.revision)}>Восстановить в черновик</Button>
    </Card>}
  </div>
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
      api.runs.list().then(items => {
        if (ticket === seq) { setRuns(items.filter(row => row.workflowId === id)); setError(false) }
      }, () => { if (ticket === seq) setError(true) })
    }
    const off = api.on('runs.changed', item => { if (item.workflowId === id) refresh() })
    refresh()
    return () => { ++seq; off() }
  }, [id])
  return <Card className="workflow-versions">
    <h3>Последние прогоны</h3>
    {error ? <p role="alert">Не удалось загрузить прогоны.</p> :
      !runs ? <p>Загружаем…</p> : !runs.length && <p>У процесса ещё нет прогонов.</p>}
    {runs?.map(item => <a key={item.id} href={workflowLink(id, item.id)}>
      <strong>{item.event.title}</strong><span>{new Date(item.createdAt).toLocaleString('ru-RU')}
        {item.version ? ' · Версия ' + item.version.revision : ''}</span><Chip>{stateNames[item.status]}</Chip>
    </a>)}
  </Card>
}
