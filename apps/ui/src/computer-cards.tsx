import { useEffect, useState } from 'react'
import { Button, Chip } from '@flow/design-system'
import type { ComputerCard, ComputerChoice } from '@flow/shared'

// S8-08: what the agent of the chat waits for the person with: entering a program, or a list of what it is about to do.
export function useComputerCards(generation?: number) {
  const [data, set] = useState<{ generation: number; items: ComputerCard[] }>()
  useEffect(() => {
    const api = window.flow
    if (!api || generation === undefined) return
    let serial = 0
    const refresh = () => {
      const ticket = ++serial
      void api.inbox.computer({ generation }).then(items => {
        if (ticket === serial) set({ generation, items })
      }, () => { if (ticket === serial) set(undefined) })
    }
    const stop = api.on('computer.reviews', refresh)
    refresh()
    return () => { serial++; stop() }
  }, [generation])
  return data && data.generation === generation ? data.items : []
}

const risks = {
  commands: 'В этой программе есть терминал: агент сможет выполнять команды с вашими правами.',
  accounts: 'В этом браузере вы вошли на свои сайты. Агент увидит их и сможет действовать от вашего имени.',
}
const gone = 'Запрос больше не действует.'

export function ComputerApproval({ card, generation, onResult }: { card: ComputerCard; generation: number; onResult: (result: string) => void }) {
  const [busy, wait] = useState(false)
  const { id, version, digest, computerRequest: { request, expiresAt } } = card
  async function decide(decision: ComputerChoice['decision']) {
    if (!window.flow || busy) return
    wait(true)
    try {
      const { result, later } = await window.flow.inbox.decideComputer({ generation, id, version, digest, decision })
      onResult(result === 'gone' ? gone : decision === 'reject' ? 'Отклонено.' : request.kind === 'action' ? later ? 'Разрешено. Агент продолжит, когда вы откроете эту сессию в чате.' : 'Разрешено. Агент продолжит в чате.' : 'Доступ разрешён до конца ответа.')
    } catch { onResult('Не удалось сохранить решение. Повторите попытку.') }
    finally { wait(false) }
  }
  const until = new Date(expiresAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
  const program = request.app && <>«{request.name}» <code>{request.app}</code></>
  return <article className="decision-card" aria-label={request.kind === 'app' ? 'Доступ к программе' : 'Подтверждение действия'}>
    <header className="decision-source"><Chip>Computer Use</Chip><span>Агент в чате</span></header>
    {request.kind === 'app' ? <>
      <h2>{request.wants === 'look' ? 'Пустить агента в программу' : 'Разрешить агенту действовать в программе'} «{request.name}»?</h2>
      <p>Программа · <code>{request.app}</code></p>
      {request.purpose && <p>Агент пишет: «{request.purpose}»</p>}
      {request.risk && <p role="note">{risks[request.risk]}</p>}
      <p className="decision-hint">{request.wants === 'look' ? '«Разрешить» — смотреть и нажимать, ' : 'Разрешение действует '}до конца этого ответа.
        {request.wants === 'look' && '«Только смотреть» — видеть окно и прокручивать: открыть другое письмо агент не сможет. '}
        «Поток» видит программу, но не отдельные нажатия. Перед удалением и отправкой агент должен показать вам перечень.</p>
    </> : <>
      <h2>{request.title}</h2>
      {program && <p>Программа · {program}</p>}
      <ol className="decision-list">{request.items.map((item, index) => <li key={index}>{item}</li>)}</ol>
      {request.risk && <p role="note">{risks[request.risk]}</p>}
      <p className="decision-hint">Агент должен сделать только это. Отменить потом может не получиться.
        {request.app && ' До конца следующего ответа он сможет действовать в этой программе, а «Поток» не видит отдельных нажатий.'}</p>
    </>}
    <footer>
      <Button variant="primary" disabled={busy} onClick={() => void decide('approve')}>Разрешить</Button>
      {request.kind === 'app' && request.wants === 'look' && <Button disabled={busy} onClick={() => void decide('look')}>Только смотреть</Button>}
      <Button variant="text" disabled={busy} onClick={() => void decide('reject')}>Не разрешать</Button>
      <small>до {until}</small>
    </footer>
  </article>
}
