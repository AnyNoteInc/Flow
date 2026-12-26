import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Chip } from '@flow/design-system'
import type { AccessSettings, CommChannel, ExtensionUsage, FlowApi, UsageRef } from '@flow/shared'
import { workflowLink } from './routes'
import './extensions.css'

// S7-12: «Расширения». Every tab is a list on the left and the details of the chosen item on the right:
// «Состояние», «Права» and «Кто пользуется». The chosen item is `?id=` of the hash, so a link opens it.

export type ExtensionItem = {
  id: string
  name: string
  /** A short state for the chip in the row. */
  state?: string
  /** Where it comes from, for the second line of the row. */
  detail?: string
  users?: UsageRef[]
}

export const plural = (count: number, one: string, few: string, many: string) => {
  const tail = count % 100, last = count % 10
  return count + ' ' + (tail > 10 && tail < 20 ? many : last === 1 ? one : last >= 2 && last <= 4 ? few : many)
}

/** The id of the chosen item in the hash of the page. */
export function chosenId(hash: string) {
  return new URLSearchParams(hash.split('?')[1] ?? '').get('id') ?? undefined
}

/** The same page with another chosen item; other parameters stay. */
export function withChosen(hash: string, id: string) {
  const [path, query] = hash.split('?')
  const params = new URLSearchParams(query ?? '')
  params.set('id', id)
  return (path || '#/') + '?' + params.toString()
}

/**
 * The chosen id, kept in the hash without a new history entry: going back leaves the tab, not the item.
 * replaceState fires no hashchange, so the page around keeps its scroll; links to another item still do.
 */
export function useChosen(): [string | undefined, (id: string) => void] {
  const [id, set] = useState(() => typeof location === 'undefined' ? undefined : chosenId(location.hash))
  useEffect(() => {
    const follow = () => set(chosenId(location.hash))
    window.addEventListener('hashchange', follow)
    return () => window.removeEventListener('hashchange', follow)
  }, [])
  function choose(next: string) {
    set(next)
    history.replaceState(history.state, '', withChosen(location.hash, next))
  }
  return [id, choose]
}

/** The chosen item, or the first one when the link names none or one that is gone. */
export function pickItem<T extends { id: string }>(items: T[], id: string | undefined) {
  return items.find(item => item.id === id) ?? items[0]
}

const processCount = (users: UsageRef[] = []) => {
  const count = users.filter(user => user.kind === 'workflow').length
  return count ? plural(count, 'процесс', 'процесса', 'процессов') : 'Без процессов'
}

export function ExtensionLayout({ label, items, selected, choose, actions, empty, children }: {
  label: string; items: ExtensionItem[]; selected?: string; choose: (id: string) => void
  actions?: ReactNode; empty?: ReactNode; children: ReactNode
}) {
  const list = useRef<HTMLUListElement>(null)
  function keys(event: KeyboardEvent) {
    const index = items.findIndex(item => item.id === selected)
    const next = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: items.length - 1 }[event.key]
    if (next === undefined || next < 0 || next >= items.length) return
    event.preventDefault()
    const id = items[next]!.id
    choose(id)
    requestAnimationFrame(() => list.current?.querySelector<HTMLElement>(`[data-item="${CSS.escape(id)}"]`)?.focus())
  }
  return <div className="extension-frame"><div className="extension-layout">
    <nav className="extension-list" aria-label={label}>
      <header><h3>{label}</h3>{actions}</header>
      {items.length ? <ul role="listbox" aria-label={label} ref={list} onKeyDown={keys}>
        {items.map(item => <li key={item.id} role="option" aria-selected={item.id === selected} data-item={item.id}
          tabIndex={item.id === selected ? 0 : -1} onClick={() => choose(item.id)}>
          <span className="extension-row">
            <span className="extension-name">{item.name}</span>
            {item.state && <Chip>{item.state}</Chip>}
          </span>
          <small>{[item.detail, item.users && processCount(item.users)].filter(Boolean).join(' · ')}</small>
        </li>)}
      </ul> : empty}
    </nav>
    <section className="extension-detail" aria-label="Сведения">{children}</section>
  </div></div>
}

export function DetailBlock({ title, children }: { title: 'Состояние' | 'Права' | 'Кто пользуется'; children: ReactNode }) {
  return <section className="extension-block" aria-label={title}><h4>{title}</h4>{children}</section>
}

/** Who uses it: `undefined` while the core answers, `'error'` when it could not. */
export type Users = UsageRef[] | 'loading' | 'error' | 'signedOut'
const channelNames: Record<CommChannel, string> = { mattermost: 'Mattermost', mail: 'Почта', telegram: 'Telegram' }

function UsageLink({ user }: { user: UsageRef }) {
  switch (user.kind) {
    case 'workflow': return <><span>Процесс</span><a href={workflowLink(user.id)}>{user.name}</a>
      <Chip>{user.state === 'published' ? 'Опубликован' : 'Черновик'}</Chip></>
    case 'repository': return <><span>Репозиторий</span><a href="#/repos">{user.id}</a></>
    case 'profile': return <><span>Профиль</span><a href={'#/extensions?id=' + encodeURIComponent('profile/' + user.name)}>{user.name}</a></>
    case 'chat': return <><span>Чат</span><a href="#/overview">{user.route === 'mcp' ? 'Чат с MCP' : 'Личные чаты'}</a></>
    case 'comms': return <><span>Связь</span><a href="#/inbox/messages">{channelNames[user.channel]}</a></>
  }
}
const userKey = (user: UsageRef) => user.kind + ':' + ('id' in user ? user.id : 'name' in user ? user.name : 'route' in user ? user.route : user.channel)

export function UsageList({ users, none = 'Пока никто не пользуется.' }: { users: Users; none?: string }) {
  if (users === 'loading') return <p className="extension-quiet">Узнаём, кто пользуется…</p>
  if (users === 'error') return <p className="extension-quiet" role="alert">Не удалось узнать, кто пользуется.</p>
  if (users === 'signedOut') return <p className="extension-quiet">Войдите в Codex, чтобы увидеть, кто пользуется.</p>
  if (!users.length) return <p className="extension-quiet">{none}</p>
  return <ul className="extension-users">{users.map(user => <li key={userKey(user)}><UsageLink user={user} /></li>)}</ul>
}

type UsageSource = { on: FlowApi['on']; extensions: Pick<FlowApi['extensions'], 'usage'> }
// The core has no event of its own for the usage: it changes with workflows, files, servers and channels.
const changes = ['workflows.changed', 'config.changed', 'mcp.changed', 'comms.changed', 'settings.accessChanged'] as const

/** Subscribe first, then read; only the latest answer is published. */
export function observeUsage(api: UsageSource, generation: number, publish: (usage: ExtensionUsage | 'error') => void) {
  let latest = 0
  function refresh() {
    const request = ++latest
    void api.extensions.usage({ generation }).then(
      usage => { if (request === latest) publish(usage) },
      () => { if (request === latest) publish('error') },
    )
  }
  const stops = changes.map(event => api.on(event, refresh))
  refresh()
  return () => { latest++; stops.forEach(stop => stop()) }
}

/** The rights of roles and sources, read only in «Расширения»: they change in «Права и безопасность». */
export function useAccess(api: FlowApi) {
  const [access, set] = useState<AccessSettings | 'error'>()
  useEffect(() => {
    let latest = 0
    const load = () => {
      const request = ++latest
      api.settings.access().then(value => { if (request === latest) set(value) }, () => { if (request === latest) set('error') })
    }
    const stops = [api.on('settings.accessChanged', load), api.on('connector.status', load)]
    load()
    return () => { latest++; stops.forEach(stop => stop()) }
  }, [api])
  return access
}

/** `key`: a change of what the tab lists, after which the core may know another usage or last check. */
export function useExtensionUsage(generation: number | undefined, key?: unknown) {
  const [usage, set] = useState<ExtensionUsage | 'error'>()
  const [attempt, retry] = useState(0)
  useEffect(() => {
    set(undefined)
    if (window.flow && generation !== undefined) return observeUsage(window.flow, generation, set)
  }, [generation, attempt, key])
  function usersOf(pick: (usage: ExtensionUsage) => UsageRef[] | undefined): Users {
    if (generation === undefined) return 'signedOut'
    if (usage === 'error') return 'error'
    return usage ? pick(usage) ?? [] : 'loading'
  }
  return { usage: usage === 'error' ? undefined : usage, usersOf, reload: () => retry(n => n + 1) }
}
