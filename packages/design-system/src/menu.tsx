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

export type ChoiceGroup = {
  label: string; value: string | undefined; options: { value: string; label: string; note?: string }[]; onChange: (value: string) => void
}

/** A button with groups of options, one chosen in each. The list stays open, so that both can be set at once. */
export function ChoiceMenu({ label, children, groups, disabled, className = '' }: {
  label: string; children: ReactNode; groups: ChoiceGroup[]; disabled?: boolean; className?: string
}) {
  return (
    <CSPProvider disableStyleElements>
      <Base.Root disabled={disabled}>
        <Base.Trigger className={`flow-button ${className}`} data-variant="text" aria-label={label} title={label}>{children}</Base.Trigger>
        <Base.Portal>
          <Base.Positioner className="flow-menu-layer" align="start" side="top" sideOffset={4} collisionPadding={8} positionMethod="fixed">
            <Base.Popup className="flow-menu-popup flow-choice-popup">
              {groups.map(group =>
                <Base.RadioGroup key={group.label} value={group.value ?? null} onValueChange={(next: string) => group.onChange(next)}>
                  <Base.GroupLabel className="flow-menu-label">{group.label}</Base.GroupLabel>
                  {group.options.map(option =>
                    <Base.RadioItem key={option.value} value={option.value} label={option.label} className="flow-menu-item">
                      <span>{option.label}{option.note && <small>{option.note}</small>}</span>
                      <Base.RadioItemIndicator className="flow-choice-mark" />
                    </Base.RadioItem>)}
                </Base.RadioGroup>)}
            </Base.Popup>
          </Base.Positioner>
        </Base.Portal>
      </Base.Root>
    </CSPProvider>
  )
}
