import { useEffect, useState } from 'react'
import type { MailCard, MailState } from '@flow/shared'
import { Button, Card, Chip } from '@flow/design-system'
import { ArrowRight, MessageSquare } from './icons'
import { useOwnerGeneration } from './owner'

function useMail<T>(generation: number | undefined, read: (generation: number) => Promise<T>) {
  const [reply, show] = useState<{ generation: number; value?: T }>()
  useEffect(() => {
    const api = window.flow
    if (!api || generation === undefined) return
    let ticket = 0
    const refresh = () => {
      const id = ++ticket
      void read(generation).then(value => {
        if (id === ticket) show({ generation, value })
      }, () => { if (id === ticket) show({ generation }) })
    }
    const stop = api.on('mail.changed', refresh)
    refresh()
    return () => { ticket++; stop() }
  }, [generation, read])
  return reply?.generation === generation ? reply : undefined
}
const status = (generation: number) => window.flow!.mail.status({ generation })
const pending = (generation: number) => window.flow!.inbox.mail({ generation })
export function useMailCards(generation?: number): MailCard[] {
  return useMail(generation, pending)?.value ?? []
}
export function useMailbox() {
  const generation = useOwnerGeneration()
  const result = useMail<MailState>(generation, status)
  return { generation, state: result?.value, error: !!result && !result.value }
}

export function MailTemplate() {
  const { state } = useMailbox()
  if (!state) return null
  return <Card><a href="#/processes?workflow=mail-digest&template=1" aria-label="Открыть схему «Разбор почты»">
    <span className="workflow-symbol"><MessageSquare size={24} /></span>
    <span><strong>Разбор почты</strong><small>Учебные письма · Сводка в Markdown</small></span>
    <Chip>{state.busy ? 'В работе' : state.ready ? 'Шаблон' : 'Остановлен'}</Chip>
    <ArrowRight size={20} />
  </a></Card>
}

export function MailReview({ card, generation, onResult }: {
  card: MailCard; generation: number; onResult: (text: string) => void
}) {
  const [busy, lock] = useState(false)
  const [error, fail] = useState(false)
  const { id, version, digest, mail } = card
  const save = mail.action === 'remember'
  async function send(decision: 'approve' | 'reject') {
    if (busy || !window.flow) return
    lock(true)
    try {
      await window.flow.inbox.decideMail({ generation, input: { id, version, digest, decision } })
      onResult(decision === 'reject' ? 'Письма останутся во входящих.' :
        save ? 'Проверяем сохранённые записи.' : 'Перенос в учебную корзину подтверждён.')
    } catch { fail(true) }
    finally { lock(false) }
  }
  return <article className="decision-card" aria-label={save ? 'Сводка по письмам' : 'Перенос писем'}>
    <header className="decision-source"><Chip>Учебная почта</Chip><a href={'#/processes?run=' + mail.runId}>К прогону</a></header>
    <h2>{save ? 'Сохранить в памяти?' : 'Переместить письма в учебную корзину?'}</h2>
    {save ? <div className="decision-draft">
      {mail.notes.map((note, i) => <p key={i}><strong>{note.category === 'lesson' ? 'Урок для роли' : 'Сводка процесса'}</strong> · {note.text}</p>)}
    </div> : <p>Сводка сохранена и проверена. Перенос затронет только указанные версии писем. Их можно восстановить из корзины.</p>}
    <p>Обработано писем — {mail.letters.length}. Вложения пропущены.</p>
    <ul>{mail.letters.map(letter => <li key={letter.id}>{letter.subject} · {letter.id} · <code>{letter.digest.slice(0, 10)}</code></li>)}</ul>
    {error && <p role="alert">Письма или память изменились. Откройте прогон и проверьте результат.</p>}
    <footer>
      <Button variant="primary" disabled={busy || error} onClick={() => void send('approve')}>
        {save ? 'Сохранить в памяти' : 'Переместить в корзину'}
      </Button>
      <Button variant="text" disabled={busy} onClick={() => void send('reject')}>{save ? 'Отклонить' : 'Оставить письма'}</Button>
    </footer>
  </article>
}
