import { useEffect, useRef, useState } from 'react'
import { Button, Field, NavigationLink } from '@flow/design-system'
import { Search, UserRound, X } from 'lucide-react'
import logo from './flow.svg'
import { groups, inbox, messages, routes, settings, type Route } from './routes'

export function Sidebar({ route }: { route: Route }) {
  const rail = useRef<HTMLElement>(null)
  const selected = route === messages ? inbox : route
  useEffect(() => {
    const active = rail.current?.querySelector<HTMLAnchorElement>('[aria-current="page"]')
    if (rail.current?.contains(document.activeElement)) active?.focus()
    active?.scrollIntoView({ block: 'nearest' })
  }, [selected])

  const link = (item: Route) => (
    <NavigationLink
      key={item.id}
      href={`#/${item.id}`}
      active={item === selected}
      label={item.label}
      icon={<item.icon aria-hidden="true" size={22} strokeWidth={1.7} />}
    />
  )

  return (
    <nav ref={rail} className="rail" aria-label="Основная навигация">
      <div className="brand">
        <img src={logo} width="40" height="26" alt="" />
        <span>Поток</span>
      </div>
      <div className="rail-items">
        {groups.map(group => (
          <div className="rail-group" key={group[0].id}>{group.map(link)}</div>
        ))}
      </div>
      <div className="rail-footer">
        {link(settings)}
        <div className="profile">
          <UserRound size={38} aria-hidden="true" />
          <div>Профиль<small>На этом устройстве</small></div>
        </div>
      </div>
    </nav>
  )
}

export function QuickJump() {
  const dialog = useRef<HTMLDialogElement>(null)
  const [query, setQuery] = useState('')
  const matches = routes.filter(route => route.label.toLowerCase().includes(query.trim().toLowerCase()))

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.code === 'KeyK') {
        event.preventDefault()
        dialog.current?.showModal()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  return (
    <header className="toolbar">
      <button
        className="quick-jump"
        aria-haspopup="dialog"
        aria-keyshortcuts="Control+K Meta+K"
        onClick={() => dialog.current?.showModal()}
      >
        <Search size={18} aria-hidden="true" />
        Перейти в раздел…
        <kbd>{navigator.platform.startsWith('Mac') ? '⌘K' : 'Ctrl K'}</kbd>
      </button>
      <dialog ref={dialog} aria-label="Быстрый переход" onClose={() => setQuery('')}>
        <div className="quick-search">
          <Field
            autoFocus
            aria-label="Поиск по разделам"
            placeholder="Название раздела"
            value={query}
            onChange={event => setQuery(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && matches[0] && !event.nativeEvent.isComposing) {
                window.location.hash = `/${matches[0].id}`
                dialog.current?.close()
              }
            }}
          />
          <Button aria-label="Закрыть" onClick={() => dialog.current?.close()}>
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
