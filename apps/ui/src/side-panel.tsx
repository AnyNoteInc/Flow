import { useEffect, useRef, type ReactNode } from 'react'
import { Button } from '@flow/design-system'
import { X } from './icons'

/** What stands beside the canvas: a block, the start, the palette, the settings or Codex. One at a time; Escape closes it. */
export function SidePanel({ title, icon, note, actions, close, children }: {
  title: string; icon?: ReactNode; note?: ReactNode; actions?: ReactNode; close: () => void; children: ReactNode
}) {
  const leave = useRef(close)
  leave.current = close
  useEffect(() => {
    // From the canvas too. A list or a dialog on top takes Escape for itself.
    const press = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !(event.target as Element).closest('dialog, [role=listbox], [role=menu], [role=combobox][aria-expanded=true]')) leave.current()
    }
    window.addEventListener('keydown', press)
    return () => window.removeEventListener('keydown', press)
  }, [])
  return <aside className="side-panel" aria-label={title}>
    <header>{icon}<h2>{title}</h2>{actions}
      <Button variant="icon" aria-label="Закрыть панель" title="Закрыть панель" onClick={close}><X size={20} /></Button></header>
    {note && <p>{note}</p>}
    {children}
  </aside>
}
