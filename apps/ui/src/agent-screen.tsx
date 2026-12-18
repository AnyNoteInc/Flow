import { useEffect, useRef, useState } from 'react'
import { Button, Card, Chip } from '@flow/design-system'
import type { RunDetail, ScreenView } from '@flow/shared'
import { ArrowRight, CheckCircle2, Clock, Monitor, MonitorCheck } from './icons'
import './agent-screen.css'

const labels = {
  running: 'Идёт проверка', paused: 'Управляете вы', pausing: 'Передаём вам…',
  resuming: 'Возвращаем…', done: 'Завершено', stopped: 'Остановлено',
}

function useScreen(id: string) {
  const [screen, show] = useState<ScreenView | null>(null)
  const [failed, fail] = useState(false)
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let here = true
    function receive(data: ScreenView | null) {
      if (!here || !data || data.runId !== id) return
      fail(false)
      show(last => last?.runId === id && last.revision >= data.revision ? last : data)
    }
    const off = api.on('agent.screen', receive)
    api.screen.status(id).then(receive, () => { if (here) fail(true) })
    return () => { here = false; off() }
  }, [id])
  return { screen: screen?.runId === id ? screen : null, failed }
}

export function AgentScreen({ run }: { run: RunDetail }) {
  const { screen, failed } = useScreen(run.id)
  const dialog = useRef<HTMLDialogElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<number>()
  const controlling = useRef(false)
  const last = run.steps.at(-1)
  const proof = [...run.steps].reverse().find(step => ['develop', 'verify'].includes(step.kind))
  const pending = run.status === 'waiting'
  const paused = screen?.state === 'paused'
  const complete = screen?.state === 'done' || screen?.state === 'stopped'
  const image = screen?.frame
  async function control() {
    if (!window.flow || !screen || controlling.current || !['running', 'paused'].includes(screen.state)) return
    controlling.current = true
    setBusy(true)
    setError(undefined)
    try {
      const { runId, threadId, revision } = screen
      const command = { runId, threadId, revision }
      if (paused) await window.flow.screen.release(command)
      else await window.flow.screen.takeover(command)
    } catch { setError(screen.revision) } finally { controlling.current = false; setBusy(false) }
  }
  const placeholder = failed ? 'Не удалось получить состояние экрана.' :
    pending && last?.kind === 'permission' ? 'Чтобы открыть тестовое окно, разрешите проверку во «Входящих».' :
      last?.kind === 'verify' && last.status === 'running' ? 'Готовим тестовое окно…' :
        (proof?.kind === 'verify' && proof.summary) || (run.status === 'running' || run.status === 'queued' ?
          'Здесь появится окно, когда начнётся проверка.' : 'В этом прогоне нет активного окна.')
  return <Card className="agent-screen" aria-label="Экран агента">
    <header><h2><Monitor size={23} />Экран агента</h2>
      {screen && <Chip data-run={paused ? 'waiting' : complete ? screen.state === 'done' ? 'completed' : 'cancelled' : 'running'}>
        {labels[screen.state]}
      </Chip>}
    </header>
    {image ? <>
      <div className="screen-preview">
        <div><MonitorCheck size={17} />Тестовый магазин<span>Запись</span></div>
        <button type="button" aria-label="Увеличить экран" aria-haspopup="dialog" onClick={() => dialog.current?.showModal()}>
          <img alt="Тестовая корзина" src={image} />
        </button>
      </div>
      <dialog ref={dialog} className="enlarged" aria-label="Просмотр окна">
        <header><h3>Тестовое окно</h3><Button variant="text" onClick={() => dialog.current?.close()}>Закрыть</Button></header>
        <img alt="Тестовая корзина" src={image} />
      </dialog>
      <ol className="screen-actions" aria-live="polite" aria-label="Действия">
        {screen.actions.slice(-5).map((action, index) =>
          <li key={index + action}><CheckCircle2 size={20} />{action}</li>)}
        {screen.next && <li className="next"><Clock size={20} />{screen.next}</li>}
      </ol>
      {!complete && <div className="screen-control">
        <p>{paused ? 'Тестовое окно передано вам. Закрытие окна оставит запись на паузе.' :
          'Воспроизведение на этом компьютере. Личные вкладки недоступны.'}</p>
        <Button variant={paused ? 'primary' : 'tonal'} disabled={busy || !['paused', 'running'].includes(screen.state)}
          onClick={() => void control()}>{paused ? 'Вернуть управление' : 'Перехватить управление'}</Button>
      </div>}
    </> : <div className="inactive-screen">
      <Monitor size={44} /><p>{placeholder}</p>
    </div>}
    {error !== undefined && error === screen?.revision && !complete && <p role="alert">Управление недоступно. Проверьте состояние прогона.</p>}
    {pending && <a href="#/inbox" className="run-link">Перейти во «Входящие» <ArrowRight size={18} /></a>}
  </Card>
}
