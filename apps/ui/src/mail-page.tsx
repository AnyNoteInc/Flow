import { useEffect, useMemo, useState } from 'react'
import { Button, Notice } from '@flow/design-system'
import { sameRevision, type RunDetail } from '@flow/shared'
import { useMailbox } from './mail-review'
import { runStates } from './last-run'
import { states } from './run-labels'
import { SidePanel } from './side-panel'
import { TemplateCanvas } from './workflow-canvas'
import { WorkflowFrame } from './workflow-frame'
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
  const blocks = useMemo(() => runStates(detail), [detail])
  const node = state?.topology.find(item => item.id === selected)
  return <WorkflowFrame title={<h1>Разбор почты</h1>}
    status={state && ('Учебный ящик на этом Mac · Входящие ' + state.inbox + ' · Пропущено ' + state.ignored + ' · Корзина ' + state.trash + (detail ? ' · ' + states[detail.status] : ''))}
    actions={<>
      {detail && <a className="flow-button" data-variant="text" href={'#/processes?run=' + detail.id + '&tab=log'}>Журнал прогона</a>}
      <a className="flow-button" data-variant="text" href="#/memory?tab=processes">Память процессов</a>
      <a className="flow-button" data-variant="text" href="#/inbox">Входящие</a>
      {state && !run && <Button variant="primary" onClick={() => void start()} disabled={busy || state.busy || !state.ready}>{state.busy ? 'Разбор идёт' : 'Запустить разбор'}</Button>}
    </>}
    notices={error || failed ? <Notice kind="error">Проверьте учебный ящик и доступ к памяти процессов.</Notice> : state && !state.ready && <Notice>Ждём готовности движка процессов.</Notice>}>
    {state && <TemplateCanvas template={state.topology} states={blocks} selected={selected} pick={pick} />}
    {state && node && <SidePanel title={node.name} close={() => pick('')}><div className="step-panel">
      <p>{descriptions[selected]}</p>
      {node.next.map(id => <Button key={id} variant="tonal" onClick={() => pick(id)}>{state.topology.find(step => step.id === id)?.name}</Button>)}
    </div></SidePanel>}
  </WorkflowFrame>
}
