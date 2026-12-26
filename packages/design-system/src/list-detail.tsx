import type { KeyboardEvent, ReactNode } from 'react'
import { nextItem } from './keys.js'

/** `note`: a second line, only when the row is unclear without it. `state`: a short word or chip at the end of the row. */
export type ListItem = { id: string; label: string; note?: ReactNode; state?: ReactNode }

/**
 * A list and the details of the chosen item: one pane that puts the list on top when it is narrow. `actions` stand by the
 * title, a search field takes a line of its own there. `empty` replaces an empty list.
 */
export function ListDetail({ label, items, selected, onSelect, actions, empty, className = '', children }: {
  label: string; items: readonly ListItem[]; selected?: string; onSelect: (id: string) => void
  actions?: ReactNode; empty?: ReactNode; className?: string; children: ReactNode
}) {
  // Without a chosen item the first one takes the keyboard.
  const current = Math.max(items.findIndex(item => item.id === selected), 0)
  function keys(event: KeyboardEvent<HTMLElement>) {
    const focused = [...event.currentTarget.children].indexOf(event.target as HTMLElement)
    const next = event.key === 'Enter' || event.key === ' ' ? focused : nextItem(event, focused, items.length, 'y')
    if (focused < 0 || next === undefined) return
    event.preventDefault()
    const { id } = items[next]!
    if (id !== selected) onSelect(id)
    ;(event.currentTarget.children[next] as HTMLElement).focus()
  }
  return (
    <div className={`flow-list-detail ${className}`}><div>
      <nav className="flow-list" aria-label={label}>
        <header><h3>{label}</h3>{actions}</header>
        {items.length ? <ul role="listbox" aria-label={label} onKeyDown={keys}>
          {items.map((item, index) => <li key={item.id} role="option" aria-selected={item.id === selected} data-item={item.id}
            tabIndex={index === current ? 0 : -1} onClick={() => onSelect(item.id)}>
            <span>{item.label}</span>{item.state}{item.note && <small>{item.note}</small>}
          </li>)}
        </ul> : empty}
      </nav>
      <section className="flow-detail" aria-label="Сведения">{children}</section>
    </div></div>
  )
}
