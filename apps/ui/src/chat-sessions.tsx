import { useEffect, useRef, useState } from 'react'
import { Button, Menu } from '@flow/design-system'
import type { ChatState, Conversation, HistoryItem } from '@flow/shared'
import { routeLabel, Transcript } from './chat-routes'
import { Archive, MoreVertical, PanelClose, Pencil, Pin, PinOff, Search, SquarePen, Trash2, Unarchive } from './icons'

/**
 * Opens a saved session: to go on with it, or only to read. One answer at a time: while it is being written, the others
 * open for reading. The core is asked: the answer may have ended since the list was drawn.
 */
export async function openSession(generation: number, id: string): Promise<{ next: ChatState } | { past: Conversation }> {
  const api = window.flow!.chat, session = { threadId: 'main', generation, id }
  if ((await api.state('main')).busy) return { past: await api.archive(session) }
  try { return { next: await api.open(session) } }
  // Its process or repository may be out of reach by now. The text can still be read.
  catch { return { past: await api.archive(session) } }
}

const dayMs = 86_400_000
/** The heading of a session in the list: pinned ones first, then by how long ago it was used. */
export function sessionGroup(item: Pick<HistoryItem, 'pinned' | 'updatedAt'>, now = new Date()) {
  if (item.pinned) return 'Закреплённые'
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const time = Date.parse(item.updatedAt)
  if (time >= midnight) return 'Сегодня'
  // A day may last 23 or 25 hours, so yesterday is found by its date.
  if (time >= new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime()) return 'Вчера'
  return time >= midnight - 6 * dayMs ? 'За неделю' : 'Ранее'
}
function sessionTime(item: HistoryItem) {
  const date = new Date(item.updatedAt)
  return ['Сегодня', 'Вчера'].includes(sessionGroup({ ...item, pinned: false }))
    ? date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' })
}

function Rename({ item, save, cancel }: { item: HistoryItem; save: (title: string) => void; cancel: () => void }) {
  const [title, setTitle] = useState(item.title)
  const field = useRef<HTMLInputElement>(null)
  useEffect(() => { field.current?.select() }, [])
  return <form className="session-rename" onSubmit={event => { event.preventDefault(); if (title.trim()) save(title.trim()) }}>
    <input ref={field} className="flow-field" aria-label="Название сессии" maxLength={140} value={title} autoFocus
      onChange={event => setTitle(event.target.value)} onKeyDown={event => { if (event.key === 'Escape') cancel() }} />
    <div>
      <Button variant="text" onClick={cancel}>Отмена</Button>
      <Button variant="tonal" type="submit" disabled={!title.trim()}>Сохранить</Button>
    </div>
  </form>
}

type Removed = { id: string; until: number }
export function Sessions({ state, blocked, start, hide, opened, readOnly, renamed }: {
  state: ChatState; blocked: boolean; start: () => void; hide: () => void
  opened: (next: ChatState) => void; readOnly: (past: Conversation) => void; renamed: (title: string) => void
}) {
  const { generation, session } = state
  const [items, setItems] = useState<HistoryItem[]>()
  const [query, setQuery] = useState('')
  const [archived, setArchived] = useState(false)
  const [editing, setEditing] = useState<string>()
  const [removed, setRemoved] = useState<Removed>()
  const [failed, setFailed] = useState<'list' | 'change' | 'restore'>()
  const [attempt, reload] = useState(0)
  const [busy, setBusy] = useState(false)
  const identity = { threadId: state.threadId, generation }
  const messages = state.messages.length
  useEffect(() => {
    let current = true
    const timer = setTimeout(() => {
      void window.flow!.chat.history({ threadId: 'main', generation, query: query.trim() || undefined, archived }).then(next => {
        if (!current) return
        setItems(next)
        setFailed(value => value === 'list' ? undefined : value)
      }, () => { if (current) setFailed('list') })
    }, query ? 200 : 0)
    return () => { current = false; clearTimeout(timer) }
  }, [generation, query, archived, attempt, messages, state.busy])
  useEffect(() => window.flow?.on('settings.accessChanged', () => reload(value => value + 1)), [])
  useEffect(() => {
    if (!removed) return
    const timer = setTimeout(() => setRemoved(undefined), Math.max(0, removed.until - Date.now()))
    return () => clearTimeout(timer)
  }, [removed])

  async function act(action: () => Promise<void>, failure: 'change' | 'restore' = 'change') {
    if (busy) return
    setBusy(true)
    setFailed(undefined)
    try { await action() }
    catch { setFailed(failure) }
    finally { setBusy(false); reload(value => value + 1) }
  }
  const api = window.flow!.chat
  const change = (id: string, change: Parameters<typeof api.update>[0]['change']) => act(async () => {
    const item = await api.update({ ...identity, id, change })
    if (id === session && change.title !== undefined) renamed(item.title)
  })
  const open = (id: string) => act(async () => {
    if (id === session) return
    const result = await openSession(generation, id)
    if ('next' in result) opened(result.next)
    else readOnly(result.past)
  })
  const remove = (id: string) => act(async () => {
    const { until } = await api.remove({ ...identity, id })
    setRemoved({ id, until: Date.parse(until) })
  })
  const restore = (id: string) => act(async () => {
    // Removing the open session started a new chat, so the identity is read again.
    const { generation } = await api.state('main')
    await api.restore({ threadId: 'main', generation, id })
    setRemoved(undefined)
  }, 'restore')

  const groups = new Map<string, HistoryItem[]>()
  for (const item of items ?? []) {
    const name = sessionGroup(item)
    groups.set(name, [...groups.get(name) ?? [], item])
  }
  return <section className="sessions" aria-label="Сессии">
    <header>
      <Button variant="icon" aria-label="Скрыть список сессий" title="Скрыть список сессий" onClick={hide}><PanelClose size={20} /></Button>
      <h2>{archived ? 'Архив' : 'Сессии'}</h2>
      <Button variant="icon" aria-label="Новая сессия" title="Новая сессия" disabled={!messages || blocked || busy} onClick={start}>
        <SquarePen size={20} aria-hidden />
      </Button>
    </header>
    <label className="session-search"><Search size={18} aria-hidden />
      <input type="search" aria-label="Найти сессию" placeholder="Найти сессию" value={query} maxLength={200} onChange={event => setQuery(event.target.value)} />
    </label>
    <div className="session-list">
      {failed === 'list' && <p role="alert">Не удалось получить список сессий.</p>}
      {items?.length === 0 && <p>{query.trim() ? 'Ничего не найдено.' : archived ? 'В архиве пусто.' : 'Здесь появятся ваши сессии.'}</p>}
      {[...groups].map(([name, rows]) => <div key={name} role="group" aria-label={name}>
        <h3>{name}</h3>
        <ul>{rows.map(item => editing === item.id
          ? <li key={item.id}><Rename item={item} cancel={() => setEditing(undefined)}
            save={title => { setEditing(undefined); void change(item.id, { title }) }} /></li>
          : <li key={item.id} data-current={item.id === session || undefined}>
            <button type="button" className="session-open" aria-current={item.id === session || undefined}
              disabled={busy || (blocked && !state.busy && item.id !== session)} onClick={() => void open(item.id)}>
              <span>{item.title}</span>
              <small>{item.id === session && state.busy ? 'Codex отвечает…' : routeLabel(item.route) + ' · ' + sessionTime(item)}</small>
            </button>
            <Menu label={'Действия с сессией «' + item.title + '»'} icon={<MoreVertical size={18} />} disabled={busy} actions={[
              { label: item.pinned ? 'Открепить' : 'Закрепить', icon: item.pinned ? <PinOff size={18} /> : <Pin size={18} />,
                onSelect: () => void change(item.id, { pinned: !item.pinned }) },
              { label: 'Переименовать', icon: <Pencil size={18} />, onSelect: () => setEditing(item.id) },
              { label: item.archived ? 'Вернуть из архива' : 'В архив', icon: item.archived ? <Unarchive size={18} /> : <Archive size={18} />,
                onSelect: () => void change(item.id, { archived: !item.archived }) },
              { label: 'Удалить', icon: <Trash2 size={18} />, danger: true, disabled: blocked && item.id === session,
                onSelect: () => void remove(item.id) },
            ]} />
          </li>)}</ul>
      </div>)}
    </div>
    {failed === 'change' && <p className="session-notice" role="alert">Не удалось изменить сессию.</p>}
    {failed === 'restore' && <p className="session-notice" role="alert">Время отмены истекло, сессия удалена.</p>}
    {removed && <p className="session-undo" role="status">Сессия удалена
      <button type="button" onClick={() => void restore(removed.id)}>Вернуть</button></p>}
    <Button variant="text" className="session-archive" onClick={() => { setArchived(!archived); setItems(undefined) }}>
      {archived ? 'К сессиям' : 'Архив'}</Button>
  </section>
}

export function PastSession({ past, generation, close, running }: {
  past: Conversation; generation: number; close: () => void
  /** The session Codex answers in meanwhile. */ running?: { title: string; cards: number; stop: () => void }
}) {
  const [during] = useState(!!running)
  return <div className="chat-content past-session" aria-label="Прошлая сессия">
    <div><Button onClick={close}>К чату</Button> {routeLabel(past.route)} · Только чтение{during ? '' : ': процесс или репозиторий сейчас недоступен.'}</div>
    {running ? <p role="status">Codex отвечает в сессии «{running.title}»{running.cards > 0 && ' и ждёт вашего решения'}. Писать здесь можно, когда он закончит.
      <Button variant="text" onClick={running.stop}>Остановить</Button></p> :
      during && <p role="status">Codex закончил. Чтобы продолжить эту сессию, выберите её в списке ещё раз.</p>}
    <Transcript generation={generation} messages={past.messages} archive={past.id} session={past.route.kind === 'personal' ? past.id : undefined} />
  </div>
}
