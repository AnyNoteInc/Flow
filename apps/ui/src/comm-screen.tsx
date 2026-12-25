import { useEffect, useRef, useState } from 'react'
import { MessageHistory } from './comm-history'
import { FollowMessage } from './comm-watch'
import type {WatchData} from './watch-data'
import { ChannelControl } from './comm-controls'
import { MessageRules, ReplyLater } from './comm-rules'
import { Suggestions } from './comm-suggestions'
import { Button, Chip } from '@flow/design-system'
import { commText, needsReply, type CommChannel, type CommView, type CommRow, type CommTarget } from '@flow/shared'
import { ArrowRight, Bot, CheckCircle2, MessagesSquare } from './icons'
import { channelNames, commHref, statusLabel, type CommData } from './comm-data'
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

export function ConversationLink({ row,data,live }: { row: CommRow;data:WatchData;live?:boolean }) {
  return <article className="decision-card comm-link" data-message={row.id}>
    <header className="decision-source"><Chip>{channelNames[row.channel]}</Chip>{row.author}<time>{when(row.at)}</time></header>
    <h2>{row.subject}</h2><p>{row.excerpt}</p>
    <footer><Chip>{statusLabel(row.status,live)}</Chip><FollowMessage row={row} data={data} compact/><a href={commHref(row.id)}>Открыть беседу <ArrowRight size={16}/></a></footer>
  </article>
}

function MessageDecision({ item, generation, allowReply, watches, live }: {watches?: WatchData; item: CommView; generation: number; allowReply: boolean; live: boolean }) {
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
        <span>{statusLabel(item.status,live)}</span>{pending && item.urgent && <strong>Срочно</strong>}</div>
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
    <FollowMessage row={item} data={watches} sample={!!item.sampleReply} disabled={busy || dirty}/>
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
      <textarea aria-label="Текст ответа" value={text} maxLength={4000} rows={Math.min(8,Math.max(4,text.split('\n').length + 2))} disabled={busy}
        onChange={event => { edit(event.target.value); fail(false) }} placeholder="Напишите ответ собеседнику"/>
      {!!text && !valid && <p role="alert">Проверьте пробелы по краям и уберите конфиденциальные данные.</p>}
      <Suggestions live={live} item={item} generation={generation} busy={busy} text={text} change={value => { edit(value); fail(false) }}/>
      {item.target.channel === 'mattermost' && item.target.root.startsWith('mr-') &&
        <p>Сохраните проверенную ссылку на MR в тексте сообщения.</p>}
      {pause > 0 && <p role="status">Пауза Telegram. Снова одобрить ответ можно {new Date(pause).toLocaleString('ru')}. Отправки по таймеру нет.</p>}
      {!allowReply && <p>Доступно только чтение. Для отправки включите ответы.</p>}
      <footer>
        {dirty || !item.draft ? <Button variant="primary" disabled={busy || !valid} onClick={() => decide('edit')}>
          Сохранить правку</Button> :
          <Button variant="primary" disabled={busy || !allowReply || !!pause} onClick={() => decide('approve')}>
            {live ? 'Одобрить и отправить' : 'Одобрить и отправить в учебный канал'}</Button>}
        <Button variant="text" disabled={busy} onClick={() => decide('reject')}>Отклонить</Button>
      </footer>
    </section>}
    {item.status === 'info' && <p>{item.analysis?.reason}</p>}
    {item.status === 'unknown' && <section className="comm-change">
      <p>{live ? '«Поток» не отправит ответ второй раз. Проверьте доставку. ' + (item.channel === 'mail' ?
        'Если письмо осталось в «Черновиках» Outlook, отправьте его оттуда.' : 'Если ответа нет в чате, напишите его в Telegram.') :
        'Повторная отправка заблокирована. Можно запросить квитанцию.'}</p>
      <Button disabled={busy} onClick={() => decide('check')}>Проверить доставку</Button></section>}
    {item.receipt && <section className="comm-receipt" aria-label="Квитанция">
      <CheckCircle2 size={22}/><div><h3>{statusLabel('sent',live)}</h3>
        <p>{when(item.receipt.at)} · {destination(item.receipt.target)}</p>
        <details><summary>Квитанция</summary><p>Операция · {item.receipt.operation}</p><p>Сообщение · {item.receipt.message}</p></details>
      </div></section>}
    <MessageHistory item={item} watches={watches} generation={generation}/>
    <ReplyLater item={item} generation={generation} disabled={busy || dirty}/>
    {item.status === 'rejected' && <p>Решение сохранено. Сообщение не отправлено.</p>}
    {error && <p role="alert">Решение не применено. Сверьте актуальную версию и доступ.</p>}
  </article>
}

function Thread({ row, data }: { row: CommRow; data: CommData }) {
  const [item, set] = useState<CommView>()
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
  return <MessageDecision live={data.live} watches={data.watches} key={item.digest} generation={generation} item={item} allowReply={
    data.accounts.some(a => a.channel === item.channel && a.connection === item.target.connection && a.enabled && a.state !== 'unavailable' && a.allowReply)} />
}

const channels = ['mail', 'telegram', 'mattermost'] as const
const sections = [
  { key: 'ready', label: 'Черновик готов', states: ['draft'] },
  { key: 'manual', label: 'Нужен ваш ответ', states: ['manual','review','unknown','failed'] },
  { key: 'progress', label: 'В работе', states: ['queued','analyzing'] },
  { key: 'later', label: 'Ответить позже', states: ['later'] },
  { key: 'info', label: 'К сведению', states: ['info'] },
  { key: 'closed', label: 'Разобрано', states: ['sent','removed','rejected'] },
]
const channelCode = { mattermost: 'ММ', telegram: 'TG', mail: '@' }
function ThreadLink({ row, current, open, live }: { row: CommRow; current?: string; open: () => void; live: boolean }) {
  return <a className="comm-row" href={commHref(row.id)} aria-current={current === row.id ? 'page' : undefined}
    onClick={open} data-thread={row.id}>
    <span className="comm-mark" data-channel={row.channel} aria-hidden="true">{channelCode[row.channel]}</span>
    <div>
      <div className="comm-author"><strong>{row.author}</strong><small>{when(row.at)}</small></div>
      <p>{row.excerpt}</p>
      <small>{channelNames[row.channel]}{row.urgent && needsReply(row.status) ? ' · Срочно' : ''}
        {row.status !== 'draft' && row.status !== 'manual' && row.status !== 'info' && ' · ' + statusLabel(row.status,live)}</small>
    </div>
  </a>
}

function Sources({ data }: { data: CommData }) {
  return <aside className="comm-sources" aria-label="Условия разбора и подключения">
    <MessageRules data={data}/>
    <section>
      <h3><MessagesSquare size={21}/>{data.live ? 'Каналы' : 'Учебные каналы'}</h3>
      {data.accounts.filter(a => a.purpose === 'personal').map(account => <ChannelControl compact live={data.live}
        key={account.connection} generation={data.generation!} account={account}/>)}
      <a href="#/extensions/connections">Управлять подключениями</a>
    </section>
  </aside>
}

export function Conversations({ data, selected }: { data: CommData; selected?: string }) {
  const [pinned, pin] = useState<string>()
  const [filter, selectFilter] = useState<CommChannel>()
  const [limit, more] = useState(6)
  const [reading, read] = useState(!!selected)
  const nav = useRef<HTMLElement>(null)
  const pane = useRef<HTMLDivElement>(null)
  const rows = data.rows.filter(r => !filter || r.channel === filter)
    .sort((a,b) => Number(a.status === 'info') - Number(b.status === 'info'))
  const active = selected ?? pinned
  const current = active ? data.rows.find(r => r.id === active) : rows.find(r => r.status === 'draft') ?? rows[0]
  const chosen = rows.findIndex(r => r.id === active)
  const shown = rows.slice(0, Math.max(limit,chosen + 1))
  const visible = new Set(shown.map(row => row.id))
  useEffect(() => {
    if (selected) read(true)
  }, [selected])
  useEffect(() => {
    if (reading) pane.current?.focus({ preventScroll: true })
  }, [reading,selected])
  function back() {
    read(false)
    if (current && filter && current.channel !== filter) selectFilter(undefined)
    requestAnimationFrame(() => nav.current?.querySelector<HTMLAnchorElement>('a[aria-current]')?.focus())
  }
  if (data.failed) return <div className="inbox-notice">Не удалось загрузить беседы. <Button onClick={data.reload}>Повторить</Button></div>
  if (data.generation === undefined) return <p className="inbox-notice">{data.live ? 'Для просмотра бесед войдите через ChatGPT.' : 'Для просмотра бесед войдите в учебный профиль.'}</p>
  return <section className="comm-workspace" aria-label="Связь">
    <div className="comm-layout" data-reading={reading && !!current}>
      <nav aria-label="Беседы" ref={nav}>
        <div className="comm-filters" role="group" aria-label="Каналы">
          {([undefined,...channels] as const).filter(ch => ch !== 'mattermost' || !data.live).map(ch => <Button key={ch ?? 'all'}
            variant={filter === ch ? 'tonal' : 'secondary'} aria-pressed={filter === ch}
            onClick={() => { selectFilter(ch); more(6) }}>
            {ch ? channelNames[ch] : 'Все'} · {ch ? data.list?.counts[ch] ?? 0 : data.rows.length}
          </Button>)}
        </div>
        {sections.map(({key,label,states}) => {
          const group = rows.filter(r => states.includes(r.status))
          if (!group.length) return null
          const links = group.filter((row,i) => (key === 'info' && i === 0) || visible.has(row.id)).map(row => <ThreadLink key={row.id} live={data.live} row={row} current={current?.id}
            open={() => { read(true); pin(row.id) }}/>)
          return key === 'info' ? <details key={key} className="comm-digest">
            <summary>{label} · {group.length}</summary>
            <p>Ответа не ждут. {group.map(row => row.subject).join(' · ')}</p>{links}
            {group.length > links.length && <Button variant="text" onClick={() => more(shown.length + 6)}>Показать ещё · {group.length - links.length}</Button>}
          </details> : <section key={key} aria-label={label}>
            <h3>{label} · {group.length}</h3>{links}
          </section>
        })}
        {rows.slice(shown.length).some(r => r.status !== 'info') && <Button variant="text" onClick={() => more(shown.length + 6)}>Показать ещё</Button>}
        {!rows.length && <p className="inbox-notice">Здесь пока нет бесед.</p>}
      </nav>
      {current ? <div className="comm-selection" ref={pane} tabIndex={-1}
        onFocusCapture={() => pin(current.id)} onPointerDownCapture={() => pin(current.id)}>
        <Button variant="text" className="comm-back" onClick={back}>К списку бесед</Button>
        <Thread row={current} data={data}/></div> : <div className="comm-empty">
          <MessagesSquare size={42}/><h2>{active ? 'Беседа недоступна' : data.live ? 'Новых сообщений нет' : 'Учебная переписка'}</h2>
          <p>{active ? 'Проверьте доступ к каналу или выберите другую беседу.' :
            data.live ? 'Включите канал справа. «Поток» читает сообщения, которые придут после этого, и готовит черновики. Отправляете ответ только вы.' :
            'Подключите учебный канал, чтобы разобрать вымышленные сообщения. Все ответы остаются на этом компьютере.'}</p>
        </div>}
      <Sources data={data}/>
    </div>
  </section>
}
