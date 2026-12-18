import { useEffect, useState } from 'react'
import { scopeName, type MailCard, type MailState } from '@flow/shared'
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
  const [error, fail] = useState('')
  const [draft, edit] = useState<string[]>()
  const { id, version, digest, mail } = card
  const save = mail.action === 'remember'
  const allSaved = save && mail.preserved.length === mail.notes.length
  const texts = draft?.map(text => text.trim())
  async function send(decision: 'approve' | 'reject' | 'edit') {
    if (busy || !window.flow) return
    lock(true)
    fail('')
    try {
      if (decision === 'edit') {
        if (texts) await window.flow.inbox.decideMail({ generation, input: { id, version, digest, decision, texts } })
        return
      }
      await window.flow.inbox.decideMail({ generation, input: { id, version, digest, decision } })
      onResult(decision === 'reject' ? 'Письма останутся во входящих.' :
        save ? 'Проверяем сохранённые записи.' : 'Перенос в учебную корзину подтверждён.')
    } catch {
      fail(decision === 'edit' ? 'Правка не принята. Проверьте текст, повторы и текущую версию.' :
        'Письма или память изменились. Откройте прогон и проверьте результат.')
    }
    finally { lock(false) }
  }
  return <article className="decision-card" aria-label={save ? 'Сводка по письмам' : 'Перенос писем'}>
    <header className="decision-source"><Chip>Учебная почта</Chip><span>Версия {version}</span>
      <a href={'#/processes?run=' + mail.runId}>К прогону</a></header>
    <h2>{allSaved ? 'Сверить сохранённые записи?' : save ? 'Сохранить в памяти?' : 'Переместить письма в учебную корзину?'}</h2>
    {save ? mail.files.map(({ scope, revision }) => {
      const key = scopeName(scope)
      const role = scope.kind === 'agent'
      const destination = role || scope.kind === 'workflow' ?
        'memory/' + (role ? 'agents' : 'workflows') + '/' + scope.key + '.md' : key
      return <section className="decision-draft decision-editor mail-notes" key={key}>
        <h3>{role ? 'Урок для роли' : 'Сводка процесса'} · <code>{destination}</code></h3>
        <small>{revision ? 'Добавить недостающие записи · исходная версия ' + revision.slice(0, 10) : 'Создать файл'}</small>
        {mail.notes.map((note, i) => scopeName(note.scope) !== key ? null : mail.preserved.includes(i) ?
          <p key={i}><strong>Уже в файле</strong> · {note.text}</p> : draft ?
          <label key={i}>{role ? 'Текст урока' : 'Сводка цепочки ' + (i + 1)}
            <textarea value={draft[i]} disabled={busy} rows={3} maxLength={1200} onChange={event => {
              fail('')
              edit(draft.map((text, index) => index === i ? event.target.value : text))
            }} />
          </label> : <p key={i}>{note.text}</p>)}
      </section>
    }) : <p>Сводка сохранена и проверена. Перенос затронет только указанные версии писем. Их можно восстановить из корзины.</p>}
    <p>Обработано писем — {mail.letters.length}. Вложения пропущены.</p>
    <ul>{mail.letters.map(letter => <li key={letter.id}>{letter.subject} · {letter.id} · <code>{letter.digest.slice(0, 10)}</code></li>)}</ul>
    {error && <p role="alert">{error}</p>}
    <footer>{draft ? <>
      <Button variant="primary" disabled={busy || texts?.some(text => !text) ||
        texts?.every((text, i) => text === mail.notes[i]?.text)} onClick={() => void send('edit')}>Обновить предложение</Button>
      <Button disabled={busy} onClick={() => { fail(''); edit(undefined) }}>Отмена</Button>
    </> : <>
      <Button variant="primary" disabled={busy} onClick={() => void send('approve')}>
        {allSaved ? 'Записи верны' : save ? 'Сохранить в памяти' : 'Переместить в корзину'}
      </Button>
      {save && !allSaved && <Button disabled={busy} onClick={() => { fail(''); edit(mail.notes.map(note => note.text)) }}>Исправить</Button>}
      <Button variant="text" disabled={busy} onClick={() => void send('reject')}>{save ? 'Отклонить' : 'Оставить письма'}</Button>
    </>}</footer>
  </article>
}
