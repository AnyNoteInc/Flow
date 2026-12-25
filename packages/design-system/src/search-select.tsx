import { useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { CSPProvider } from '@base-ui/react/csp-provider'
import { Combobox } from '@base-ui/react/combobox'

export type SearchOption = { value: string; label: string; description?: ReactNode }

export type SearchSelectProps = {
  value: string | undefined
  onChange: (value: string) => void
  options: readonly SearchOption[]
  /** The field's name inside the list, as its label and placeholder. */
  search?: string
  /** Shown when nothing matches. */
  empty?: string
  id?: string
  className?: string
  title?: string
  disabled?: boolean
  'aria-label'?: string
  'aria-labelledby'?: string
}

/** A Select for a long list: the list opens with a search field above it (S7-11, the branches of a repository). */
export function SearchSelect({ value, onChange, options, search = 'Поиск', empty = 'Ничего не найдено', className = '', disabled, ...trigger }: SearchSelectProps) {
  const button = useRef<HTMLButtonElement>(null)
  // A modal dialog covers everything outside itself, so its lists have to open inside it.
  const [host, setHost] = useState<HTMLElement | null>(null)
  const labels = new Map(options.map(option => [option.value, option]))
  const current = value !== undefined && labels.has(value) ? value : null
  return (
    // The page forbids inline <style> elements; everything the list needs is in styles.css.
    <CSPProvider disableStyleElements>
      <Combobox.Root items={options.map(option => option.value)} value={current} disabled={disabled}
        itemToStringLabel={(item: string) => labels.get(item)?.label ?? item}
        onOpenChange={open => { if (open) setHost(button.current?.closest('dialog') ?? null) }}
        onValueChange={(next: string | null) => { if (next !== null && next !== current) onChange(next) }}>
        <Combobox.Trigger ref={button} className={`flow-select ${className}`} data-value={current ?? ''} {...trigger}>
          <span className="flow-select-value">{current !== null ? labels.get(current)?.label : null}</span>
          <svg className="flow-select-arrow" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
            <path d="m7 10 5 5 5-5z" fill="currentColor" />
          </svg>
        </Combobox.Trigger>
        <Combobox.Portal container={host ?? undefined}>
          <Combobox.Positioner className="flow-select-layer" positionMethod="fixed" align="start" sideOffset={4} collisionPadding={8}>
            <Combobox.Popup className="flow-select-popup flow-search-popup">
              <Combobox.Input className="flow-field flow-search-field" placeholder={search} aria-label={search} />
              <Combobox.Empty className="flow-search-empty">{empty}</Combobox.Empty>
              <Combobox.List className="flow-select-list">
                {(item: string) => {
                  const option = labels.get(item)!
                  return (
                    <Combobox.Item key={item} value={item} className="flow-select-item" data-value={item}>
                      <span className="flow-select-text">
                        <span>{option.label}</span>
                        {option.description && <small>{option.description}</small>}
                      </span>
                      <Combobox.ItemIndicator className="flow-select-check">
                        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
                          <path d="m9.6 17.6-5.2-5.2 1.4-1.4 3.8 3.8 8.6-8.6 1.4 1.4z" fill="currentColor" />
                        </svg>
                      </Combobox.ItemIndicator>
                    </Combobox.Item>
                  )
                }}
              </Combobox.List>
            </Combobox.Popup>
          </Combobox.Positioner>
        </Combobox.Portal>
      </Combobox.Root>
    </CSPProvider>
  )
}
