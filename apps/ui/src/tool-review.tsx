import { useEffect, useState } from 'react'
import { addressShown, visible, type ToolCard, type ToolCardReason, type ToolCardStatus } from '@flow/shared'
import { Button, Chip } from '@flow/design-system'

export function useToolCards(generation?: number) {
  const [data, set] = useState<{ generation: number; items: ToolCard[] }>()
  useEffect(() => {
    const api = window.flow
    if (!api || generation === undefined) return
    let serial = 0
    const refresh = () => {
      const ticket = ++serial
      void api.inbox.tools({ generation }).then(items => {
        if (ticket === serial) set({ generation, items })
      }, () => { if (ticket === serial) set(undefined) })
    }
    const events = [api.on('tools.changed', refresh), api.on('mcp.changed', refresh), api.on('settings.accessChanged', refresh)]
    refresh()
    return () => { serial++; events.forEach(stop => stop()) }
  }, [generation])
  return data && data.generation === generation ? data.items : []
}

/** A call the person still has to answer, or one that is being made. The rest is history. */
export const toolWaits = (card: ToolCard) => card.status === 'pending' || card.status === 'applying'
const reasons: Record<ToolCardReason, string> = {
  refused: 'Сервер ответил ошибкой.', changed: 'Сервер или права изменились.', elapsed: 'Срок карточки истёк.',
  authorization: 'Сервер не принял ключ или вход.', credentialStore: 'Нет доступа к сохранённому ключу.', offline: 'Нет связи с сервером.',
  timeout: 'Сервер не ответил вовремя.', tooLarge: 'Ответ слишком большой, он не показан.', withheld: 'В ответе были секретные данные, он не показан.',
}
const states: Record<Exclude<ToolCardStatus, 'pending'>, string> = {
  applying: 'Выполняется', done: 'Выполнено', failed: 'Не выполнено', unknown: 'Неизвестно, выполнено ли', rejected: 'Отклонено', expired: 'Не действует',
}

export function ToolApproval({ card, generation, onResult }: {
  card: ToolCard; generation: number; onResult: (result: string) => void
}) {
  const [busy, wait] = useState(false)
  const { id, digest, version, status, outcome, toolRequest: review } = card
  const { target, input, conversation } = review
  async function decide(decision: 'approve' | 'reject') {
    if (!window.flow || busy) return
    wait(true)
    try {
      const { result } = await window.flow.inbox.decideTool({ generation, id, digest, version, decision })
      onResult(result === 'gone' ? 'Запрос больше не действует.' : decision === 'reject' ? 'Отклонено.' :
        conversation ? 'Разрешено. Агент узнает итог и продолжит в чате.' : 'Разрешено. Итог появится на карточке.')
    } catch { onResult('Не удалось сохранить решение. Повторите попытку.') }
    finally { wait(false) }
  }
  const until = new Date(review.expiresAt).toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })
  return <article className="decision-card" aria-label="Разрешение инструмента">
    <header className="decision-source"><Chip>MCP-сервер</Chip><span>{review.server}</span>
      {status !== 'pending' && <Chip>{states[status]}</Chip>}
      {review.runId && <a href={'#/processes?run=' + review.runId}>Открыть прогон</a>}</header>
    <h2>{status === 'pending' ? 'Разрешить «' + target.tool + '»?' : target.tool}</h2>
    {/^https?:/.test(review.endpoint) ? <p>Куда · <code>{visible(addressShown(review.endpoint))}</code></p> :
      <details><summary>Команда сервера</summary><code>{visible(review.endpoint)}</code></details>}
    {review.workflow && <p>Процесс · {review.workflow}</p>}
    <div className="decision-draft">{Object.keys(input).length ? Object.entries(input).map(([key, value]) =>
      <p key={key}><strong>{visible(key)}</strong> · {visible(typeof value === 'string' ? value : JSON.stringify(value))}</p>) : <p>Без параметров.</p>}</div>
    {status === 'pending' ? <>
      <p className="decision-hint">«Поток» выполнит именно этот вызов, один раз. Отменить потом может не получиться.</p>
      <footer>
        <Button variant="primary" disabled={busy} onClick={() => void decide('approve')}>Разрешить один раз</Button>
        <Button variant="text" disabled={busy} onClick={() => void decide('reject')}>Отклонить</Button>
        <small>до {until}</small>
      </footer>
    </> : <>
      {status === 'unknown' && <p role="note">Вызов отправлен, но подтверждения нет. Проверьте на сервере, прежде чем повторять.</p>}
      {outcome?.reason && <p>{reasons[outcome.reason]}</p>}
      {outcome?.text && <section className="decision-draft" aria-label="Ответ сервера"><p>{visible(outcome.text)}</p></section>}
    </>}
  </article>
}
