import { useCallback, useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { Button, Field, NavigationLink } from '@flow/design-system'
import { Search, Menu, Account, Science, X } from './icons'
import { shortcutDefaults, type SettingsValues, type AuthStatus } from '@flow/shared'
import { groups, inbox, inboxHistory, messages, routes, settings, type Route } from './routes'

export function Sidebar({ route, collapsed = false, toggle, count }: {
  route: Route; collapsed?: boolean; toggle?: () => void; count?: number
}) {
  const rail = useRef<HTMLElement>(null)
  const selected = route === messages || route === inboxHistory ? inbox : route
  useEffect(() => {
    const active = rail.current?.querySelector<HTMLAnchorElement>('[aria-current="page"]')
    if (rail.current?.contains(document.activeElement)) active?.focus()
    if (active?.closest('.rail-items')) active.scrollIntoView({ block: 'nearest' })
  }, [selected])

  const link = (item: Route) => (
    <NavigationLink
      key={item.id}
      href={`#/${item.id}`}
      active={item === selected}
      label={item.label}
      icon={<item.icon filled={item === selected} />}
      badge={item === inbox ? count : undefined}
    />
  )

  return (
    <nav ref={rail} className="rail" data-compact={collapsed} aria-label="Основная навигация">
      <div className="brand">
        <Button variant="icon" aria-label={collapsed ? 'Развернуть меню' : 'Свернуть меню'} onClick={toggle}
          aria-controls="destinations" aria-expanded={!collapsed}><Menu /></Button>
        <svg width="36" height="26" viewBox="0 0 40 26" fill="none" aria-hidden="true">
          <path d="M11 5C6.6 5 3.5 8.4 3.5 13s3.1 8 7.5 8c6 0 12-16 18-16 4.4 0 7.5 3.4 7.5 8s-3.1 8-7.5 8c-6 0-12-16-18-16z"
            stroke="currentColor" strokeWidth="3.6" strokeLinecap="round" />
        </svg>
        <span>Поток</span>
      </div>
      <div className="rail-items" id="destinations">
        {groups.map(group => (
          <div className="rail-group" key={group[0].id}>{group.map(link)}</div>
        ))}
      </div>
      <div className="rail-footer">
        {link(settings)}
      </div>
    </nav>
  )
}

export function QuickJump({ account, shortcuts = shortcutDefaults }: { account?: AuthStatus; shortcuts?: SettingsValues['shortcuts'] }) {
  const replay = account?.mode === 'replay'
  const connection = !window.flow ? 'Предпросмотр' : !account ? 'Проверка Codex' :
    replay ? 'Тестовый режим' : !account.available ? 'Войти в Codex' :
    account.mode === 'smoke' ? 'Разовый сеанс' : 'Codex подключён'
  const dialog = useRef<HTMLDialogElement>(null)
  const [query, setQuery] = useState('')
  const matches = routes.filter(route => route.label.toLowerCase().includes(query.trim().toLowerCase()))

  const openSearch = useCallback(() => {
    const search = dialog.current
    if (!search || search.open) return
    // A native close event can arrive after the next opening. Reset before
    // showModal focuses the field so a delayed event cannot erase new input.
    flushSync(() => setQuery(''))
    search.showModal()
  }, [])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.altKey || event.shiftKey || event.isComposing || event.defaultPrevented || (!event.metaKey && !event.ctrlKey)) return
      if (event.code === 'Key' + shortcuts.inbox) {
        event.preventDefault()
        if (!event.repeat && !document.querySelector('dialog[open]')) location.hash = '#/inbox'
      }
      if (event.code === 'Key' + shortcuts.jump) {
        event.preventDefault()
        if (event.repeat) return
        if (dialog.current?.open) dialog.current.close()
        else openSearch()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [openSearch, shortcuts])

  return (
    <header className="toolbar">
      <button
        className="quick-jump"
        aria-haspopup="dialog"
        aria-keyshortcuts={'Control+' + shortcuts.jump + ' Meta+' + shortcuts.jump}
        onClick={openSearch}
      >
        <Search size={24} aria-hidden="true" />
        Быстрый переход
        <kbd>{navigator.platform.startsWith('Mac') ? '⌘' + shortcuts.jump : 'Ctrl ' + shortcuts.jump}</kbd>
      </button>
      <a href="#/connections" className="profile" data-mode={account?.mode} title="Состояние Codex и вход">
        {replay ? <Science size={20} /> : <Account />} {connection}
      </a>
      <dialog ref={dialog} aria-label="Быстрый переход">
        <div className="quick-search">
          <Field
            autoFocus
            aria-label="Поиск по разделам"
            placeholder="Название раздела"
            value={query}
            onChange={event => setQuery(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && matches[0] && !event.nativeEvent.isComposing) {
                event.preventDefault()
                event.stopPropagation()
                window.location.hash = `/${matches[0].id}`
                dialog.current?.close()
              }
            }}
          />
          <Button variant="icon" aria-label="Закрыть" onClick={() => dialog.current?.close()}>
            <X size={18} aria-hidden="true" />
          </Button>
        </div>
        <div className="quick-results">
          {matches.map(item => (
            <a href={`#/${item.id}`} key={item.id} onClick={() => dialog.current?.close()}>
              <item.icon size={18} aria-hidden="true" />
              {item.label}
            </a>
          ))}
          {!matches.length && <p role="status">Такого раздела нет</p>}
        </div>
      </dialog>
    </header>
  )
}
