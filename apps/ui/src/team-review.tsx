import { useEffect, useState } from 'react'
import { Button, Chip } from '@flow/design-system'
import type { TeamInboxItem } from '@flow/shared'

/** Cards of the team inbox that the core keeps in sync with the team server. */
export function useTeamCards() {
  const [cards, set] = useState<TeamInboxItem[]>([])
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let serial = 0
    const load = () => {
      const request = ++serial
      api.team.cards().then(next => { if (request === serial) set(next) }, () => { if (request === serial) set([]) })
    }
    const stop = api.on('team.cards', load)
    load()
    return () => { serial++; stop() }
  }, [])
  return cards
}

const states = { pending: 'Нужно решение', approved: 'Одобрено', returned: 'На доработке', rejected: 'Отклонено', expired: 'Устарело' }
const failures = {
  unauthorized: 'Сервер не принял ключ устройства. Подключите устройство заново в настройках.',
  unreachable: 'Нет связи с сервером команды. Решение не отправлено.',
  stale: 'Карточка изменилась на сервере. Проверьте актуальную версию.',
  unknown: 'Карточка больше не ожидает решения.',
}

export function TeamReview({ item, onResult }: { item: TeamInboxItem; onResult: (text: string) => void }) {
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const { content } = item
  async function decide(decision: 'approve' | 'reject') {
    if (!window.flow || busy) return
    setBusy(true)
    setFailure('')
    try {
      const result = await window.flow.team.decide({
        server: item.server, decision: { id: item.id, version: item.version, digest: item.digest, decision },
      })
      if (result.ok) onResult(decision === 'approve' ? 'Решение отправлено: одобрено.' : 'Решение отправлено: отклонено.')
      else setFailure(failures[result.reason])
    } catch { setFailure(failures.unreachable) } finally { setBusy(false) }
  }
  return <article className="decision-card team-card" aria-label={'Сервер команды · ' + item.title}>
    <header className="decision-source">
      <Chip>Сервер команды</Chip><span>{content.workflow} · {states[item.status]}</span>
      <time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString('ru-RU')}</time>
    </header>
    <h2>{item.title}</h2>
    <p>Шаг · {content.step}</p>
    <section className="publication-details">
      <h3>Отчёт агента</h3>
      <pre className="team-report">{content.report}</pre>
    </section>
    {failure && <p role="alert">{failure}</p>}
    {item.status === 'pending' && <footer>
      <Button variant="primary" disabled={busy} onClick={() => void decide('approve')}>Одобрить</Button>
      <Button variant="text" disabled={busy} onClick={() => void decide('reject')}>Отклонить</Button>
    </footer>}
  </article>
}
