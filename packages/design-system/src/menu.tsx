import type { ReactNode } from 'react'
import { CSPProvider } from '@base-ui/react/csp-provider'
import { Menu as Base } from '@base-ui/react/menu'

export type MenuAction = { label: string; icon?: ReactNode; danger?: boolean; disabled?: boolean; onSelect: () => void }

/** An icon button with a list of actions. */
export function Menu({ label, icon, actions, disabled, className = '' }: {
  label: string; icon: ReactNode; actions: MenuAction[]; disabled?: boolean; className?: string
}) {
  return (
    <CSPProvider disableStyleElements>
      <Base.Root disabled={disabled}>
        <Base.Trigger className={`flow-button ${className}`} data-variant="icon" aria-label={label} title={label}>{icon}</Base.Trigger>
        <Base.Portal>
          <Base.Positioner className="flow-menu-layer" align="end" sideOffset={4} collisionPadding={8} positionMethod="fixed">
            <Base.Popup className="flow-menu-popup">
              {actions.map(action =>
                <Base.Item key={action.label} className="flow-menu-item" data-danger={action.danger || undefined}
                  disabled={action.disabled} onClick={action.onSelect}>{action.icon}{action.label}</Base.Item>)}
            </Base.Popup>
          </Base.Positioner>
        </Base.Portal>
      </Base.Root>
    </CSPProvider>
  )
}
