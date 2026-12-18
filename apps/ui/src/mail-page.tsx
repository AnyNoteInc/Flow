import { useEffect, useState } from 'react'
import { Button, Card, Chip } from '@flow/design-system'
import { sameRevision, type RunDetail } from '@flow/shared'
import { useMailbox } from './mail-review'
import { WorkflowCanvas, stateNames } from './workflow-canvas'
import { ArrowRight, Science } from './icons'
import './workflow.css'

const descriptions: Record<string, string> = {
  collect: 'Читаем текстовые письма из учебной папки. Пропускаем вложения и уже обработанные версии.',
  summary: 'Собираем цепочки и выделяем решения, ответственных и сроки. Ответ Codex воспроизводится из тестовой записи.',
  remember: 'Проверьте сводку и урок роли во «Входящих». До одобрения память останется без изменений.',
  save: 'Записываем подтверждённые заметки в Markdown и повторно читаем файлы для проверки.',
  trash: 'Во «Входящих» проверьте список писем и подтвердите перенос. Можно оставить их на месте.',
  move: 'Сверяем версии писем и переносим их в учебную корзину. Другие файлы останутся на месте.',
}

export function MailPage({ run }: { run: string | null }) {
  const { generation, state, error } = useMailbox()
  const [selected, pick] = useState('collect')
  const [detail, view] = useState<RunDetail>()
  const [busy, lock] = useState(false)
  const [failed, fail] = useState(false)
  useEffect(() => {
    const id = run || state?.run
    const api = window.flow
    if (!api || !state || !id) { view(undefined); return }
    let active = true
    void api.runs.get(id).then(result => {
      if (active) view(result.workflowId === state.workflow && sameRevision(result.version, state.version) ? result : undefined)
    }, () => { if (active) view(undefined) })
    return () => { active = false }
  }, [run, state])
  async function start() {
    if (!state || generation === undefined || busy || !window.flow) return
    lock(true)
    fail(false)
    try { await window.flow.mail.start({ generation, version: state.version }) }
    catch { fail(true) }
    finally { lock(false) }
  }
  const node = state?.topology.find(item => item.id === selected)
  return <section className="workflow-page">
    <div className="workflow-context">
      <a className="workflow-back" href="#/processes"><ArrowRight size={18} />Все процессы</a>
      <Chip>Учебный ящик · Только на этом устройстве</Chip>
    </div>
    <div className="workflow-toolbar">
      <div><h1>Разбор почты</h1>{state && <p>Во входящих — {state.inbox} · Пропущено — {state.ignored} · В корзине — {state.trash}</p>}</div>
      {state && !run && <Button variant="primary" onClick={() => void start()} disabled={busy || state.busy || !state.ready}>
        <Science size={20} />{state.busy ? 'Разбор идёт' : 'Запустить разбор'}
      </Button>}
    </div>
    {state && !state.ready && <p role="status">Ждём готовности n8n.</p>}
    {(error || failed) && <p role="alert">Проверьте учебный ящик и доступ к памяти процессов.</p>}
    <div className="workflow-controls">
      <div className="workflow-actions">
        {detail && <><Chip>{stateNames[detail.status]}</Chip><a href={'#/processes?run=' + detail.id + '&tab=log'}>Журнал прогона</a></>}
        <a href="#/memory?tab=processes">Память процессов</a>
      </div>
      <a href="#/inbox">Перейти во «Входящие»</a>
    </div>
    {state && node && <div className="workflow-layout">
      <WorkflowCanvas template={state.topology} run={detail} selected={selected} pick={pick} />
      <Card className="workflow-inspector" aria-label="Параметры шага">
        <Chip>Шаг {state.topology.indexOf(node) + 1} из {state.topology.length}</Chip>
        <h3>{node.name}</h3><p>{descriptions[selected]}</p>
        {node.next.map(id => <Button key={id} variant="tonal" onClick={() => pick(id)}>
          {state.topology.find(step => step.id === id)?.name}
        </Button>)}
      </Card>
    </div>}
  </section>
}
