import { useEffect, useState } from 'react'
import { Button, Card, Chip } from '@flow/design-system'
import type { ComputerUseStatus, WorkflowSummary } from '@flow/shared'
import { Monitor, Science } from './icons'
import { useEngine } from './engine-status'

const descriptions = {
  active: 'Новая ошибка Sentry запускает проверку оплаты. Данные остаются на этом компьютере.',
  loading: 'Загружаем тестовый процесс…',
  lastValid: 'Шаблон изменился. Пока работает последняя проверенная версия.',
  invalid: 'Шаблон не загружен. Восстановите исходный файл workflows/sentry-fix.json в папке «Потока».',
  unavailable: 'Не удалось подключить процесс к n8n. Проверьте состояние движка.',
  offline: 'Ждём подключения движка…',
}
export function Sample({ full = false }: { full?: boolean }) {
  const { status } = useEngine()
  const [template, setTemplate] = useState<WorkflowSummary>()
  const [computer, setComputer] = useState<ComputerUseStatus>()
  const [starting, setStarting] = useState(false)
  const [feedback, showFeedback] = useState('')
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let initial = true
    let first = true
    const definition = api.on('workflows.changed', info => {
      if (info.id === 'sentry-fix') { initial = false; setTemplate(info); setFailed(false) }
    })
    const readiness = api.on('computerUse.changed', info => { first = false; setComputer(info) })
    api.workflows.list().then(list => {
      if (initial) setTemplate(list.find(item => item.id === 'sentry-fix'))
    }, () => { if (initial) setFailed(true) })
    api.computerUse.status().then(info => { if (first) setComputer(info) }, () => {})
    return () => { initial = false; first = false; definition(); readiness() }
  }, [])
  if (!status || status.state === 'unavailable' || !template) return null
  const runnable = status.state === 'ready' && ['active', 'lastValid'].includes(template.state)
  const display = computer?.simulated && computer.reason === 'ready'
  const other = computer?.simulated && computer.platformSupported && computer.canInstall
  async function inject(screen = false) {
    if (!window.flow || !runnable || starting) return
    setStarting(true)
    showFeedback('')
    setFailed(false)
    try {
      if (screen) {
        let current = await window.flow.computerUse.status()
        if (!current.simulated || !current.platformSupported) throw new Error('Unavailable')
        if (current.canInstall) current = await window.flow.computerUse.install()
        if (!current.simulated || current.reason !== 'ready') throw new Error('Unavailable')
      }
      const result = await window.flow.rules.sample()
      if (result.kind === 'skipped') showFeedback('Событие принято. Подходящего запуска нет. Проверьте правила событий.')
      else if (result.kind === 'pending') showFeedback('Событие принято. Доставка отложена до готовности процесса или освобождения места во «Входящих».')
      else if (result.kind === 'card') window.location.hash = '#/inbox?item=' + result.cardId
      else if (full) window.location.hash = '#/inbox'
    } catch { setFailed(true) } finally { setStarting(false) }
  }
  return <Card className="sample-start" data-full={full} data-template={template.state}>
    <div>
      <h2><Science size={22} />{template.name}
        {full && <Chip data-run={runnable ? 'completed' : 'waiting'}>{runnable ? 'Активен' : 'Не запущен'}</Chip>}
      </h2>
      <p role={template.draft || template.state === 'unavailable' ? 'alert' : undefined}>{descriptions[template.state]}</p>
      {full && <p>Разработчик → Ревьюер → Проверка интерфейса → Ваше решение</p>}
    </div>
    <div>
      <Button variant="tonal" disabled={starting || !runnable} onClick={() => void inject(!!display)}>
        {display && <Monitor size={18} />}
        {starting ? 'Создаём…' : status.state === 'starting' ? 'Запускаем движок…' :
          display ? 'Запустить с показом экрана' : 'Подать тестовую ошибку'}
      </Button>
      {other && <Button variant="text" disabled={starting || !runnable} onClick={() => void inject(true)}>
        <Monitor size={18} />Запустить с показом экрана
      </Button>}
    </div>
    {feedback && <p role="status">{feedback}</p>}
    {(failed || status.state === 'failed') && <p role="alert">Проверьте движок и подключение Codex.</p>}
  </Card>
}
