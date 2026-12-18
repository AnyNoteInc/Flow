import { useEffect, useState } from 'react'
import { Card, Chip } from '@flow/design-system'
import type { EngineStatus } from '@flow/shared'
import { Spline } from './icons'

const labels = {
  starting: 'Запускается',
  ready: 'Готов',
  recovering: 'Перезапускается',
  failed: 'Ошибка',
  unavailable: 'Не подключён',
  stopped: 'Остановлен',
}
const issues = {
  component: 'Компонент n8n не установлен или не прошёл проверку. Проверьте сборку «Потока».',
  storage: 'Проверьте доступ «Потока» к системному хранилищу ключей.',
  health: 'Движок перестал отвечать. Проверьте журнал сеанса.',
  profile: 'Нельзя открыть локальную папку движка. Проверьте её содержимое и права.',
  boot: 'Не удалось запустить локальный процесс. Подробности доступны в журнале сеанса.',
}

export function useEngine() {
  const [status, setStatus] = useState<EngineStatus>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let initial = true
    const stop = api.on('engine.changed', update => {
      initial = false
      setFailed(false)
      setStatus(update)
    })
    api.engine.status().then(value => { if (initial) setStatus(value) }, () => { if (initial) setFailed(true) })
    return () => { initial = false; stop() }
  }, [])
  return { status, failed }
}

export function EnginePanel({ status, failed }: ReturnType<typeof useEngine>) {
  return (
    <Card className="config engine-panel">
      <header>
        <h2><Spline />Движок процессов</h2>
        <Chip role="status" data-state={status?.state}>{status ? labels[status.state] :
          !window.flow ? 'Предпросмотр' : failed ? 'Нет связи' : 'Проверяем…'}</Chip>
      </header>
      {status ? <>
        <p>n8n {status.version} · Слотов для одновременного запуска — {status.slots}</p>
        {status.state === 'recovering' ? <p>Восстанавливаем локальное соединение.</p> :
          status.reason && <p>{issues[status.reason]}</p>}
      </> : <p>{failed ? 'Не удалось прочитать состояние движка.' :
        window.flow ? 'Проверяем подключение…' : 'Запуск доступен в настольном приложении.'}</p>}
    </Card>
  )
}

export function Processes() {
  return <EnginePanel {...useEngine()} />
}
