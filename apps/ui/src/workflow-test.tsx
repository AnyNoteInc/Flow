import { useEffect, useRef, useState } from 'react'
import { Button, Card, Chip } from '@flow/design-system'
import { channelNames } from './comm-data'
import { commChannel, instructionPresets, sameRevision, type VersionedWorkflow, type WorkflowTestFailure, type WorkflowTestReport, type WorkflowDocument } from '@flow/shared'
import { CheckCircle2, Science, Square } from './icons'
import './workflow.css'

const reasons: Record<WorkflowTestFailure, string> = {
  unavailable: 'Локальная проверка недоступна. Проверьте состояние n8n.',
  stale: 'Версия изменилась. Проверьте новый черновик.',
  missingFixture: 'Для источника, проекта или канала этого процесса нет данных для проверки.',
  forbidden: 'Граф содержит запрещённый шаг.',
  cancelled: 'Проверка отменена.',
  timeout: 'Проверка заняла слишком много времени.',
  unexpectedStep: 'Шаг не соответствует утверждённому порядку.',
  engine: 'Не удалось выполнить проверку в n8n.',
  agent: 'Codex не ответил на шаг процесса.',
  busy: 'Другая проверка ещё выполняется.',
  removed: 'В процессе есть шаги, которых больше нет. Замените их в редакторе.',
}

export function TestReport({ value, fromMessage }: { value: WorkflowTestReport; fromMessage?: boolean }) {
  const destination = fromMessage && commChannel.safeParse(value.channel)
  return <Card className="workflow-report" aria-label="Отчёт о проверке">
    <h3><CheckCircle2 size={20} />Проверка пройдена · Версия {value.version.revision}</h3>
    <p>{value.summary}</p>
    <div className="workflow-actions"><Chip>Событий — {value.events}</Chip>
      <Chip>Шагов — {value.steps.length}</Chip>{value.channel && <Chip>{destination && destination.success ?
        'Черновик · ' + channelNames[destination.data] : 'Черновик для #' + value.channel}</Chip>}
      <Chip>Отправлено — {value.sent}</Chip>
    </div>
    {value.profiles?.map(profile => <p key={profile.id}>
      {profile.id} · {profile.model} · усилие {{ low: 'низкое', medium: 'среднее', high: 'высокое' }[profile.effort]}
      {profile.instruction !== 'standard' && ' · ' + instructionPresets[profile.instruction]}
    </p>)}
    <details><summary>Данные проверки</summary>
      <p>Выполнение n8n № {value.executionId} · {new Date(value.finishedAt).toLocaleString('ru-RU')}</p>
      <p>Схема · <code>{value.version.digest}</code></p>
      <p>Набор данных · <code>{value.fixture}</code></p>
    </details>
  </Card>
}

export function WorkflowTest({ draft, graph, dirty, changed }: {
  draft: VersionedWorkflow; graph: WorkflowDocument; dirty: boolean; changed: (value: WorkflowTestReport | null) => void
}) {
  const [pending, setPending] = useState<string>()
  const [step, setStep] = useState('')
  const [message, setMessage] = useState('')
  const [error, setError] = useState(false)
  const [report, setReport] = useState<WorkflowTestReport | null>(null)
  const serial = useRef(0)
  const { revision, digest } = draft
  const id = draft.graph.id
  useEffect(() => {
    const ticket = ++serial.current
    setReport(null)
    changed(null)
    window.flow?.workflows.lastTest({ id, version: { revision, digest } }).then(value => {
      if (ticket === serial.current && value && sameRevision(value.version, { revision, digest })) {
        setReport(value); changed(value)
      }
    }, () => { if (ticket === serial.current) { setMessage(reasons.unavailable); setError(true) } })
    return () => { ++serial.current }
  }, [id, revision, digest, changed])
  useEffect(() => { setMessage('') }, [graph])
  useEffect(() => {
    if (!pending) return
    const stop = window.flow?.on('workflows.testStep', item => {
      if (item.testId === pending && item.status === 'running') setStep(graph.nodes.find(node => node.id === item.nodeId)?.name ?? '')
    })
    return () => { stop?.(); setStep('') }
  }, [pending, graph])
  async function run() {
    if (!window.flow || pending) return
    const testId = crypto.randomUUID()
    const ticket = ++serial.current
    setPending(testId)
    setMessage('')
    setError(false)
    try {
      if (dirty) {
        const result = await window.flow.workflows.validate(graph)
        if (ticket !== serial.current) return
        setMessage(result.ok ? 'Схема корректна. Сохраните её для тестового прогона.' : reasons[result.reason])
        setError(!result.ok)
        return
      }
      changed(null)
      setReport(null)
      const value = await window.flow.workflows.test({ id, version: { revision, digest }, testId })
      if (ticket !== serial.current) return
      if (value.ok) { setReport(value); changed(value) }
      else { setMessage(reasons[value.reason]); setError(value.reason !== 'cancelled') }
    } catch {
      if (ticket === serial.current) { setMessage(dirty ? 'Проверьте поля схемы.' : reasons.unavailable); setError(true) }
    } finally { if (ticket === serial.current) setPending(undefined) }
  }
  return <>
    <div className="workflow-toolbar workflow-test">
      <p role={message && error ? 'alert' : 'status'}>{pending ? step ? 'Проверяем блок «' + step + '»…' : 'Готовим проверку…' : message ||
        (dirty ? 'Проверка структуры не сохраняет изменения.' : 'Тестовые данные · Без внешних запросов и отправки')}</p>
      {pending ? <Button variant="text" onClick={() => void window.flow?.workflows.cancelTest(pending).catch(() => {
        setMessage(reasons.unavailable); setError(true)
      })}><Square size={18} />Отменить тест</Button> :
        <Button variant="secondary" onClick={() => void run()}><Science size={18} />{dirty ? 'Проверить структуру' :
          report ? 'Проверить снова' : 'Протестировать'}</Button>}
    </div>
    {report && !pending && !dirty && <TestReport value={report} fromMessage={graph.trigger.kind === 'message'} />}
  </>
}
