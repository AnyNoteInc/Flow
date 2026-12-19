import { useEffect, useState } from 'react'
import { Button, Chip } from '@flow/design-system'
import { commText, needsReply, type CommAccess, type CommDetail, type CommRow, type CommTarget } from '@flow/shared'
import { ArrowRight, Bot, CheckCircle2, MessagesSquare, RefreshCw } from './icons'
import { channelNames, commHref, responseLabels, type CommData } from './comm-data'
import './comm-screen.css'

const when = (at: number) => new Date(at).toLocaleString('ru', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
function destination(target: CommTarget) {
  switch (target.channel) {
    case 'mattermost': return (target.sender === 'bot' ? 'Бот проекта' : 'Вы') + ' → ' +
      (target.space === 'direct' ? 'личный диалог ' : '#') + target.room + ' · ветка ' + target.root
    case 'mail': return target.mailbox + ' → ' + target.recipient
    case 'telegram': return 'Вы → диалог ' + target.chat + ' · ответ на сообщение ' + target.replyTo
  }
}

export function ConversationLink({ row }: { row: CommRow }) {
  return <article className="decision-card comm-link" data-message={row.id}>
    <header className="decision-source"><Chip>{channelNames[row.channel]}</Chip>{row.author}<time>{when(row.at)}</time></header>
    <h2>{row.subject}</h2><p>{row.excerpt}</p>
    <footer><Chip>{responseLabels[row.status]}</Chip><a href={commHref(row.id)}>Открыть беседу <ArrowRight size={16}/></a></footer>
  </article>
}

function ConnectionButton({ generation, access }: { generation: number; access: CommAccess }) {
  const [busy, wait] = useState(false)
  const [failed, fail] = useState(false)
  async function load() {
    if (busy) return
    wait(true); fail(false)
    try {
      if (!access.enabled) await window.flow!.comms.configure({ generation, access: {
        channel: access.channel, connection: access.connection, revision: access.revision, enabled: true, allowReply: true } })
      await window.flow!.comms.refresh({ generation, channel: access.channel })
    } catch { fail(true) } finally { wait(false) }
  }
  return <div className="comm-connection">
    <Button variant={access.enabled ? 'text' : 'tonal'} disabled={busy} onClick={load}>
      {access.enabled && <RefreshCw size={18}/>}
      {busy ? 'Загрузка…' : (access.enabled ? 'Обновить ' : 'Подключить ') + (access.channel === 'mail' ? 'почту' : channelNames[access.channel])}
    </Button>
    {failed && <span role="alert">Не удалось получить сообщения. Повторите попытку.</span>}
  </div>
}

function MessageDecision({ item, generation, allowReply }: { item: CommDetail & { retryAt?: number }; generation: number; allowReply: boolean }) {
  const [text, edit] = useState(item.draft ?? '')
  const [busy, wait] = useState(false)
  const [error, fail] = useState(false)
  const [now, setNow] = useState(Date.now)
  const pause = item.retryAt && item.retryAt > now ? item.retryAt : 0
  useEffect(() => {
    if (!pause) return
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(86400000, Math.max(1, pause - Date.now())))
    return () => clearTimeout(timer)
  }, [pause, now])
  const dirty = text !== (item.draft ?? '') || item.status === 'review'
  const pending = needsReply(item.status)
  const valid = commText.safeParse(text).success
  async function decide(decision: 'approve' | 'edit' | 'reject' | 'check') {
    if (busy) return
    const { id, version, digest } = item
    const input = decision === 'edit' ? { id, version, digest, decision, text } as const : { id, version, digest, decision }
    wait(true); fail(false)
    try { await window.flow!.inbox.decideMessage({ generation, input }) }
    catch { fail(true) } finally { wait(false) }
  }
  return <article className="comm-thread" data-message={item.id} aria-label="Беседа">
    <header>
      <div className="comm-byline"><Chip>{channelNames[item.channel]}</Chip>
        <span>{responseLabels[item.status]}</span>{pending && item.urgent && <strong>Срочно</strong>}</div>
      <h2>{item.subject}</h2>
      <p>{destination(item.target)}</p>
      {item.target.channel === 'mail' && <div className="comm-envelope">
        {item.target.from !== item.target.recipient && <p><strong>Адрес ответа отличается от автора письма</strong><br/>
          Автор · {item.target.from}<br/>Ответ получит · {item.target.recipient}</p>}
        <p>Тема ответа · Re: {item.target.subject}</p>
        <p>В ответ на письмо · {item.target.parent}</p>
        <p>Один получатель. Без копий и вложений.</p>
      </div>}
      {item.runId && <a href={'#/processes?run=' + item.runId}>Открыть связанный прогон</a>}
    </header>
    <ol aria-label="Переписка">{item.posts.map(post =>
      <li key={post.externalId} data-own={post.self}>
        <div><strong>{post.author}</strong><time>{when(post.at)}</time></div>
        <p>{post.kind === 'deleted' ? 'Сообщение удалено' : post.text}</p>
      </li>)}</ol>
    {item.previous && <section className="comm-change"><h3>Беседа изменилась</h3>
      <p>Ранее · {destination(item.previous.target)}</p><p>{item.previous.author} · {item.previous.text}</p>
      <p>Сверьте ответ с последней репликой и сохраните его заново.</p></section>}
    {pending && item.status !== 'unknown' && <section className="comm-composer">
      <h3><Bot size={21}/>{item.draft ? 'Черновик ответа' : 'Ваш ответ'}</h3>
      <textarea aria-label="Текст ответа" value={text} maxLength={4000} rows={4} disabled={busy}
        onChange={event => { edit(event.target.value); fail(false) }} placeholder="Напишите ответ собеседнику"/>
      {!!text && !valid && <p role="alert">Проверьте пробелы по краям и уберите конфиденциальные данные.</p>}
      {item.analysis && <details><summary>Почему так</summary><p>{item.analysis.reason}</p>
        {item.analysis.workflow === 'sentry-fix' && <p>Связанный процесс · Исправление ошибки Sentry</p>}</details>}
      {item.target.channel === 'mattermost' && item.target.root.startsWith('mr-') &&
        <p>Сохраните проверенную ссылку на MR в тексте сообщения.</p>}
      {pause > 0 && <p role="status">Пауза Telegram. Снова одобрить ответ можно {new Date(pause).toLocaleString('ru')}. Отправки по таймеру нет.</p>}
      {!allowReply && <p>Доступно только чтение. Для отправки включите ответы.</p>}
      <footer>
        {dirty || !item.draft ? <Button variant="primary" disabled={busy || !valid} onClick={() => decide('edit')}>
          Сохранить правку</Button> :
          <Button variant="primary" disabled={busy || !allowReply || !!pause} onClick={() => decide('approve')}>
            Одобрить и отправить в учебный канал</Button>}
        <Button variant="text" disabled={busy} onClick={() => decide('reject')}>Отклонить</Button>
      </footer>
    </section>}
    {item.status === 'info' && <p>{item.analysis?.reason}</p>}
    {item.status === 'unknown' && <section className="comm-change">
      <p>Повторная отправка заблокирована. Можно запросить квитанцию.</p>
      <Button disabled={busy} onClick={() => decide('check')}>Проверить доставку</Button></section>}
    {item.receipt && <section className="comm-receipt" aria-label="Квитанция">
      <CheckCircle2 size={22}/><div><h3>Доставлено в учебный канал</h3>
        <p>{when(item.receipt.at)} · {destination(item.receipt.target)}</p>
        <details><summary>Квитанция</summary><p>Операция · {item.receipt.operation}</p><p>Сообщение · {item.receipt.message}</p></details>
      </div></section>}
    {item.status === 'rejected' && <p>Решение сохранено. Сообщение не отправлено.</p>}
    {error && <p role="alert">Решение не применено. Сверьте актуальную версию и доступ.</p>}
  </article>
}

function Thread({ row, data }: { row: CommRow; data: CommData }) {
  const [item, set] = useState<CommDetail & { retryAt?: number }>()
  const [failed, fail] = useState(false)
  const { generation } = data
  useEffect(() => {
    if (generation === undefined) return
    let active = true
    fail(false)
    void window.flow!.comms.get({ generation, id: row.id }).then(value => {
      if (active) set(value)
    }, () => { if (active) fail(true) })
    return () => { active = false }
  }, [generation, row])
  if (generation === undefined) return null
  if (failed) return <p className="inbox-notice" role="alert">Беседа недоступна.</p>
  if (!item || item.digest !== row.digest) return <p className="inbox-notice">Открываем беседу…</p>
  return <MessageDecision key={item.digest} generation={generation} item={item} allowReply={
    data.accounts.some(a => a.channel === item.channel && a.connection === item.target.connection && a.enabled && a.allowReply)} />
}

export function Conversations({ data, selected }: { data: CommData; selected?: string }) {
  const [pinned, pin] = useState<string>()
  if (data.failed) return <div className="inbox-notice">Не удалось загрузить беседы. <Button onClick={data.reload}>Повторить</Button></div>
  if (data.generation === undefined) return <p className="inbox-notice">Для просмотра бесед войдите в учебный профиль.</p>
  const rows = data.rows
  const active = selected ?? pinned
  const current = active ? rows.find(r => r.id === active) : rows.find(r => r.status === 'draft') ?? rows[0]
  return <section className="comm-workspace" aria-label="Связь">
    <header><span><MessagesSquare size={22}/>Учебные каналы</span>
      {data.accounts.filter(access => access.purpose === 'personal').map(access => <ConnectionButton key={access.connection} generation={data.generation!} access={access}/>)}</header>
    {rows.length ? <div className="comm-layout">
      <nav aria-label="Беседы">{rows.map(row => <a key={row.id} href={commHref(row.id)}
        aria-current={current?.id === row.id ? 'page' : undefined}>
        <span>{row.author}<small>{channelNames[row.channel]}</small></span><p>{row.excerpt}</p>
        <small>{responseLabels[row.status]}</small>
      </a>)}</nav>
      {current ? <div className="comm-selection" onFocusCapture={() => pin(current.id)} onPointerDownCapture={() => pin(current.id)}>
        <Thread row={current} data={data}/></div> : <p className="inbox-notice">Беседа недоступна.</p>}
    </div> : <p className="inbox-notice">Подключите учебный канал, чтобы разобрать вымышленные сообщения. Все ответы остаются на этом компьютере.</p>}
  </section>
}
