import type { ComponentProps, ReactNode } from 'react'

type ButtonProps = ComponentProps<'button'> & { variant?: 'primary' | 'secondary' | 'tonal' | 'text' | 'icon' }

export function Button({ variant = 'secondary', type = 'button', className = '', ...props }: ButtonProps) {
  return <button className={`flow-button ${className}`} data-variant={variant} type={type} {...props} />
}

export function Field({ className = '', ...props }: ComponentProps<'input'>) {
  return <input className={`flow-field ${className}`} {...props} />
}

/** A `Field` of several lines; the person can make it taller. */
export function Textarea({ className = '', rows = 3, ...props }: ComponentProps<'textarea'>) {
  return <textarea className={`flow-field flow-textarea ${className}`} rows={rows} {...props} />
}

export function Card({ className = '', ...props }: ComponentProps<'section'>) {
  return <section className={`flow-card ${className}`} {...props} />
}

export function Chip({ className = '', ...props }: ComponentProps<'span'>) {
  return <span className={`flow-chip ${className}`} {...props} />
}

export function Badge({ children }: { children: ReactNode }) {
  return <span className="flow-badge">{children}</span>
}

type NavigationLinkProps = {
  href: string
  icon: ReactNode
  label: string
  active: boolean
  badge?: number
}

export function NavigationLink({ icon, href, label, active, badge }: NavigationLinkProps) {
  return (
    <a className="flow-nav-link" href={href} aria-current={active ? 'page' : undefined}
      aria-label={label} aria-description={badge ? 'Ожидают решения ' + badge : undefined} title={label}>
      {icon}
      <span className="flow-nav-label">{label}</span>
      {badge ? <Badge>{badge}</Badge> : null}
    </a>
  )
}
