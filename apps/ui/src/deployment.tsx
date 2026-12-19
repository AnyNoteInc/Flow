import { useEffect, useState } from 'react'
import type { DeploymentView, TeamStatus } from '@flow/shared'
import { CircleAlert } from './icons'

/** The deployment mode as the core reports it. The device token never reaches the renderer. */
export function useDeployment() {
  const [view, set] = useState<DeploymentView>()
  const [failed, fail] = useState(false)
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let fresh = true
    const stop = api.on('team.changed', next => { fresh = false; set(next); fail(false) })
    api.team.status().then(next => { if (fresh) set(next) }, () => { if (fresh) fail(true) })
    return () => { fresh = false; stop() }
  }, [])
  return { view, failed, update: set }
}

export const connectionProblems: Partial<Record<TeamStatus['state'], string>> = {
  unreachable: 'Нет связи с сервером команды.',
  untrusted: 'Сертификат сервера не прошёл проверку.',
  unauthorized: 'Сервер не принял ключ этого устройства. Подключите устройство заново.',
  incompatible: 'Сервер отвечает на другой версии протокола или от имени другого устройства.',
}

/** Shown across the app while the team mode is on and the team server is out of reach. */
export function DeploymentBanner() {
  const { view } = useDeployment()
  const problem = view?.mode === 'team' ? connectionProblems[view.status.state] : undefined
  if (!problem) return null
  return <div className="team-banner" role="alert">
    <CircleAlert size={20} aria-hidden />
    <div>
      <strong>Сервер команды недоступен</strong>
      <p>{problem} Не работают публикация процессов команды, карточки и решения команды, запуски на сервере.
        Личные процессы продолжают работать на этом устройстве.</p>
      <a href="#/settings?group=deployment">Режим развёртывания</a>
    </div>
  </div>
}
