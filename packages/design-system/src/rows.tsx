import { useId, type ReactNode } from 'react'

/** Rows one under another, with thin dividers between them; `title` names the group. */
export function Rows({ title, children }: { title?: string; children: ReactNode }) {
  const id = useId()
  return <div className="flow-rows" role={title && 'group'} aria-labelledby={title && id}>{title && <h3 id={id}>{title}</h3>}{children}</div>
}

/** A name on the left and what acts on it on the right. `hint` only when the name does not explain itself; the control carries its own `aria-label`. */
export function Row({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children?: ReactNode }) {
  return <div className="flow-row"><span>{label}{hint && <small>{hint}</small>}</span>{children}</div>
}

/** A row that is on or off. A press on the text switches it too. */
export function Switch({ label, hint, checked, disabled, onChange }: {
  label: string; hint?: ReactNode; checked?: boolean; disabled?: boolean; onChange: (value: boolean) => void
}) {
  const id = useId()
  return (
    <label className="flow-row">
      <span>{label}{hint && <small id={id}>{hint}</small>}</span>
      <input className="flow-switch" type="checkbox" role="switch" aria-label={label} aria-describedby={hint ? id : undefined}
        disabled={disabled} checked={checked === true} onChange={event => onChange(event.target.checked)} />
    </label>
  )
}
