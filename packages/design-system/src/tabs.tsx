import type { KeyboardEvent, ReactNode } from 'react'
import { Badge } from './components.js'
import { nextItem } from './keys.js'

/** `badge`: how many wait for the person. */
type Tab<Id extends string> = { id: Id; label: string; badge?: number }
type TabsProps<Id extends string> = { label: string; selected?: Id; className?: string } & (
  | { items: readonly (Tab<Id> & { href: string })[]; onSelect?: undefined; panel?: undefined }
  | { items: readonly Tab<Id>[]; onSelect: (id: Id) => void; panel: string }
)

/** Parts of a screen on one line: links when every part has an address, otherwise tabs of the `TabPanel` with the id `panel`. */
export function Tabs<Id extends string>({ label, selected, className = '', ...props }: TabsProps<Id>) {
  // The number is described, so that the name of a tab stays the same while it changes.
  const name = ({ label, badge }: Tab<Id>) => badge ?
    { 'aria-label': label, 'aria-description': 'Ожидают решения ' + badge, children: <>{label}<Badge>{badge}</Badge></> } : { children: label }
  if (!props.onSelect) return (
    <nav className={`flow-tabs ${className}`} aria-label={label}>
      {props.items.map(item => <a key={item.id} className="flow-tab" href={item.href} aria-current={item.id === selected ? 'page' : undefined} {...name(item)} />)}
    </nav>
  )
  const { items, onSelect, panel } = props
  // Without a chosen tab the first one takes the keyboard.
  const current = Math.max(items.findIndex(item => item.id === selected), 0)
  function keys(event: KeyboardEvent<HTMLElement>) {
    const next = nextItem(event, current, items.length, 'x')
    if (next === undefined) return
    event.preventDefault()
    onSelect(items[next]!.id)
    ;(event.currentTarget.children[next] as HTMLElement).focus()
  }
  return (
    <div className={`flow-tabs ${className}`} role="tablist" aria-label={label} onKeyDown={keys}>
      {items.map((item, index) => <button key={item.id} type="button" className="flow-tab" role="tab" id={panel + '-' + item.id}
        aria-selected={item.id === selected} aria-controls={panel} tabIndex={index === current ? 0 : -1} onClick={() => onSelect(item.id)} {...name(item)} />)}
    </div>
  )
}

/** What the chosen tab of `Tabs` shows. */
export function TabPanel({ id, tab, className, children }: { id: string; tab: string; className?: string; children: ReactNode }) {
  return <div id={id} role="tabpanel" aria-labelledby={id + '-' + tab} className={className}>{children}</div>
}

/** One of a few short choices that takes effect at once. */
export function Segmented<Value extends string>({ label, options, value, onChange, disabled }: {
  label: string; options: readonly { value: Value; label: string; icon?: ReactNode }[]; value?: Value; onChange: (value: Value) => void; disabled?: boolean
}) {
  return (
    <div className="flow-segmented" role="group" aria-label={label}>
      {options.map(option => <button key={option.value} type="button" aria-pressed={option.value === value} disabled={disabled}
        onClick={() => { if (option.value !== value) onChange(option.value) }}>{option.icon}{option.label}</button>)}
    </div>
  )
}
