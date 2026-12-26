import type { ReactNode } from 'react'
import { Symbol } from './symbols.js'

/** What happened and what to do next, in the flow of the page. An error is read out at once. */
export function Notice({ kind = 'info', action, children }: { kind?: 'info' | 'warning' | 'error'; action?: ReactNode; children: ReactNode }) {
  return <div className="flow-notice" data-kind={kind} role={kind === 'error' ? 'alert' : 'status'}><Symbol name={kind} /><p>{children}</p>{action}</div>
}

/** Nothing here yet: one sentence and, if something can be done about it, one button. */
export function Empty({ action, children }: { action?: ReactNode; children: ReactNode }) {
  return <div className="flow-empty"><p>{children}</p>{action}</div>
}
