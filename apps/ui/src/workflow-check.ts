import { useEffect, useState, useSyncExternalStore } from 'react'
import { sameRevision, type GraphRevision, type WorkflowTestFailure, type WorkflowTestReport } from '@flow/shared'
import type { BlockState } from './run-labels'

export const checkFailures: Record<WorkflowTestFailure, string> = {
  unavailable: 'Проверка сейчас недоступна: движок процессов ещё запускается или остановлен.',
  stale: 'Пока шла проверка, черновик или настройки ролей изменились. Проверьте ещё раз.',
  missingFixture: 'Процессу нечего дать на проверку: его подключения больше нет.',
  forbidden: 'В процессе есть блок или запуск, который больше не работает.',
  cancelled: 'Проверка остановлена.',
  timeout: 'Проверка не уложилась в отведённое время.',
  unexpectedStep: 'Блок сработал не по порядку. Проверьте ещё раз.',
  engine: 'Движок процессов не выполнил проверку. Повторите.',
  agent: 'Codex не ответил. Проверьте вход в ChatGPT и повторите.',
  busy: 'Идёт проверка другого процесса. Дождитесь её конца.',
  removed: 'В процессе есть блоки или запуск, которых в «Потоке» больше нет. Уберите их и проверьте снова.',
  text: 'В тексте процесса есть невидимые символы. Уберите их в отмеченных полях.',
}
export interface Check {
  testId: string; version: GraphRevision; running: boolean; failed?: WorkflowTestFailure
  blocks: ReadonlyMap<string, { status: BlockState; summary?: string }>
}
/** Checks of this session. One may take an hour: it goes on while the person looks at other pages. */
const checks = new Map<string, Check>()
const listeners = new Set<() => void>()
function put(id: string, check?: Check) {
  if (check) checks.set(id, check); else checks.delete(id)
  listeners.forEach(tell => tell())
}
const subscribe = (tell: () => void) => { listeners.add(tell); return () => { listeners.delete(tell) } }

export async function startCheck(id: string, version: GraphRevision) {
  const api = window.flow
  if (!api || checks.get(id)?.running) return
  const testId = crypto.randomUUID()
  put(id, { testId, version, running: true, blocks: new Map() })
  const stop = api.on('workflows.testStep', step => {
    const check = checks.get(id)
    if (step.testId === testId && check) put(id, { ...check, blocks: new Map(check.blocks).set(step.nodeId, { status: step.status, summary: step.summary }) })
  })
  const result = await api.workflows.test({ id, version, testId }).catch(() => ({ ok: false, reason: 'unavailable' }) as const)
  stop()
  const { failed, ...check } = checks.get(id)!
  void failed
  // A block that was working when the check ended did not finish.
  const blocks = new Map([...check.blocks].map(([node, block]) => [node, block.status === 'running' ? { ...block, status: 'cancelled' as const } : block]))
  put(id, { ...check, blocks, running: false, ...(!result.ok && { failed: result.reason }) })
}
export function stopCheck(id: string) {
  const check = checks.get(id)
  if (check?.running) void window.flow?.workflows.cancelTest(check.testId).catch(() => {})
}
export function useCheck(id: string, version?: GraphRevision | null) {
  const check = useSyncExternalStore(subscribe, () => checks.get(id))
  const [report, setReport] = useState<WorkflowTestReport | null>(null)
  const revision = version?.revision, digest = version?.digest, running = check?.running
  useEffect(() => {
    if (!revision || !digest || running) return
    let active = true
    window.flow?.workflows.lastTest({ id, version: { revision, digest } }).then(value => { if (active) setReport(value) }, () => { if (active) setReport(null) })
    return () => { active = false }
  }, [id, revision, digest, running])
  // Answers and failures of another version say nothing about this one.
  const current = check && (check.running || check.failed === 'stale' || sameRevision(check.version, version)) ? check : undefined
  return { check: current, report: !running && report && sameRevision(report.version, version) ? report : null }
}
/** «Закрыть» under a failed check. */
export function forgetCheck(id: string) { if (!checks.get(id)?.running) put(id) }
