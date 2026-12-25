import { Children, Fragment, isValidElement, useRef, useState } from 'react'
import type { ComponentProps, ReactElement, ReactNode } from 'react'
import { CSPProvider } from '@base-ui/react/csp-provider'
import { Select as Base } from '@base-ui/react/select'

type OptionProps = ComponentProps<'option'> & { description?: ReactNode }

/** One row of a Select. The Select reads its props, the element itself never reaches the page. */
export function Option(props: OptionProps): ReactElement | null {
  void props
  return null
}

/** A titled part of the list, with Option children. */
export function OptionGroup(props: { label: string; children?: ReactNode }): ReactElement | null {
  void props
  return null
}

type Choice = { value: string; label: ReactNode; description?: ReactNode; disabled: boolean }
type Part = { label?: string; choices: Choice[] }

function flatten(children: ReactNode): ReactElement[] {
  return Children.toArray(children).flatMap(child => {
    if (!isValidElement<{ children?: ReactNode }>(child)) return []
    return child.type === Fragment ? flatten(child.props.children) : [child]
  })
}

function readParts(children: ReactNode) {
  const parts: Part[] = []
  for (const child of flatten(children)) {
    if (child.type === OptionGroup) {
      const { label, children: nested } = child.props as ComponentProps<typeof OptionGroup>
      parts.push({ label, choices: flatten(nested).filter(item => item.type === Option).map(readChoice) })
      continue
    }
    if (child.type !== Option) throw new Error('Select accepts only Option and OptionGroup')
    const last = parts.at(-1)
    if (last && last.label === undefined) last.choices.push(readChoice(child))
    else parts.push({ choices: [readChoice(child)] })
  }
  return parts.filter(part => part.choices.length > 0)
}

function readChoice(element: ReactElement): Choice {
  const { value, children, description, disabled } = element.props as OptionProps
  // As in HTML, an option without a value stands for its own text.
  const text = typeof children === 'string' || typeof children === 'number' ? children : ''
  return { value: String(value ?? text), label: children, description, disabled: !!disabled }
}

export type SelectProps = {
  value: string | number | undefined
  onChange: (value: string) => void
  children: ReactNode
  id?: string
  className?: string
  title?: string
  disabled?: boolean
  required?: boolean
  'aria-label'?: string
  'aria-labelledby'?: string
  'aria-describedby'?: string
}

export function Select({ value, onChange, children, className = '', disabled, required, ...trigger }: SelectProps) {
  const button = useRef<HTMLButtonElement>(null)
  // A modal dialog covers everything outside itself, so its lists have to open inside it.
  const [host, setHost] = useState<HTMLElement | null>(null)
  const current = String(value ?? '')
  const parts = readParts(children)
  const chosen = parts.flatMap(part => part.choices).find(choice => choice.value === current)

  return (
    // The page forbids inline <style> elements; everything the list needs is in styles.css.
    <CSPProvider disableStyleElements>
      <Base.Root value={current} disabled={disabled} required={required}
        onOpenChange={open => { if (open) setHost(button.current?.closest('dialog') ?? null) }}
        onValueChange={next => { if (next !== null && next !== current) onChange(next) }}>
        <Base.Trigger ref={button} className={`flow-select ${className}`} data-value={current} {...trigger}>
          <span className="flow-select-value">{chosen?.label}</span>
          <svg className="flow-select-arrow" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
            <path d="m7 10 5 5 5-5z" fill="currentColor" />
          </svg>
        </Base.Trigger>
        <Base.Portal container={host ?? undefined}>
          <Base.Positioner className="flow-select-layer" alignItemWithTrigger={false} positionMethod="fixed"
            align="start" sideOffset={4} collisionPadding={8}>
            <Base.Popup className="flow-select-popup">
              <Base.List className="flow-select-list">
                {parts.map((part, index) => part.label === undefined
                  ? part.choices.map(choice => <Row key={choice.value} choice={choice} />)
                  : <Base.Group key={index} className="flow-select-group">
                    <Base.GroupLabel className="flow-select-group-label">{part.label}</Base.GroupLabel>
                    {part.choices.map(choice => <Row key={choice.value} choice={choice} />)}
                  </Base.Group>)}
              </Base.List>
            </Base.Popup>
          </Base.Positioner>
        </Base.Portal>
      </Base.Root>
    </CSPProvider>
  )
}

function Row({ choice }: { choice: Choice }) {
  return (
    <Base.Item className="flow-select-item" value={choice.value} disabled={choice.disabled} data-value={choice.value}>
      <span className="flow-select-text">
        <Base.ItemText render={<span />}>{choice.label}</Base.ItemText>
        {choice.description && <small>{choice.description}</small>}
      </span>
      <Base.ItemIndicator className="flow-select-check">
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
          <path d="m9.6 17.6-5.2-5.2 1.4-1.4 3.8 3.8 8.6-8.6 1.4 1.4z" fill="currentColor" />
        </svg>
      </Base.ItemIndicator>
    </Base.Item>
  )
}
