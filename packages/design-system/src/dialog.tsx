import { useId, useLayoutEffect, useRef, type ReactNode } from 'react'
import { Symbol } from './symbols.js'

/**
 * A modal window that is open while it is mounted: `{open && <Dialog …>}`. `onClose` is called after the person closed it.
 * With `onSubmit` it is a form, which a press beside the window does not close. `actions` go to the right below; without
 * them there is a cross. `busy` keeps it open until the work is done.
 */
export function Dialog({ title, onClose, onSubmit, actions, busy, wide, className = '', children }: {
  title: string; onClose: () => void; onSubmit?: () => void; actions?: ReactNode; busy?: boolean; wide?: boolean; className?: string; children: ReactNode
}) {
  const element = useRef<HTMLDialogElement>(null)
  const id = useId()
  useLayoutEffect(() => {
    const dialog = element.current!
    dialog.showModal()
    // Closed while it is still in the page, it gives the focus back to what opened it.
    return () => dialog.close()
  }, [])
  const content = <>
    <h2 id={id}>{title}</h2>
    <div className="flow-dialog-body">{children}</div>
    {actions && <footer>{actions}</footer>}
  </>
  return (
    <dialog ref={element} className={`flow-dialog ${className}`} data-wide={wide || undefined} aria-labelledby={id}
      closedby={busy ? 'none' : onSubmit ? 'closerequest' : 'any'}
      // The event also comes from windows inside this one, and once more after the owner has closed it.
      onClose={event => { if (event.target === element.current) onClose() }}>
      {onSubmit ? <form onSubmit={event => { event.preventDefault(); onSubmit() }}>{content}</form> : <div>{content}</div>}
      {!actions && <button type="button" className="flow-button" data-variant="icon" aria-label="Закрыть" title="Закрыть" disabled={busy}
        onClick={() => element.current?.close()}><Symbol name="close" /></button>}
    </dialog>
  )
}
