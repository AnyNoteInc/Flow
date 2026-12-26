import { useEffect, useRef, useState } from 'react'
import type { BrowserCard } from '@flow/shared'
import { Button, Chip } from '@flow/design-system'

// S7-08: what the agent asks in the built-in browser: a new site, or a form to send.
export function useBrowserCards(generation?: number) {
  const [data, set] = useState<{ generation: number; items: BrowserCard[] }>()
  useEffect(() => {
    const api = window.flow
    if (!api || generation === undefined) return
    let serial = 0
    const refresh = () => {
      const ticket = ++serial
      void api.inbox.browser({ generation }).then(items => {
        if (ticket === serial) set({ generation, items })
      }, () => { if (ticket === serial) set(undefined) })
    }
    const stop = api.on('browser.reviews', refresh)
    refresh()
    return () => { serial++; stop() }
  }, [generation])
  return data && data.generation === generation ? data.items : []
}

/** The host the form goes to, which may be another site than the page's: that is where the data lands. */
export function formSite(form: { action: string; method: string }) {
  if (form.method === 'dialog') return undefined
  try { return new URL(form.action).host || undefined } catch { return undefined }
}
function Picture({ card, generation }: { card: BrowserCard; generation: number }) {
  const [url, setUrl] = useState<string>()
  const [error, setError] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const { id, version, digest } = card
  useEffect(() => {
    let open = true
    window.flow?.inbox.browserPreview({ generation, id, version, digest }).then(value => { if (open) setUrl(value) }, () => { if (open) setError(true) })
    return () => { open = false }
  }, [generation, id, version, digest])
  if (error) return <p role="alert">Снимок страницы недоступен.</p>
  return <div className="screenshot">
    <button type="button" aria-haspopup="dialog" disabled={!url} onClick={() => dialog.current?.showModal()}>
      {url && <img src={url} alt="" />}<span>Снимок страницы</span>
    </button>
    <dialog ref={dialog} aria-label="Снимок страницы" onClick={event => { if (event.target === dialog.current) dialog.current.close() }}>
      <header><h3>Снимок страницы</h3><Button variant="text" onClick={() => dialog.current?.close()}>Закрыть</Button></header>
      {url && <img src={url} alt="Страница с формой, поля пароля закрашены" />}
    </dialog>
  </div>
}

export function BrowserApproval({ card, generation, onResult }: { card: BrowserCard; generation: number; onResult: (result: string) => void }) {
  const [busy, wait] = useState(false)
  const { id, digest, version, browserRequest: review } = card
  const { request, run } = review
  // S7-09: a card of a process's browser step. The run goes on by itself; rejecting it cancels the run.
  const next = run ? 'Прогон продолжится.' : 'Напишите в чате, чтобы агент продолжил.'
  async function decide(decision: 'approve' | 'reject') {
    if (!window.flow || busy) return
    wait(true)
    try {
      await window.flow.inbox.decideBrowser({ generation, id, digest, version, decision })
      onResult(decision === 'reject' ? (run ? 'Запрос отклонён, прогон отменён.' : 'Запрос отклонён.') : request.kind === 'site'
        ? 'Сайт разрешён агенту. ' + next : request.kind === 'signin' ? 'Вход отмечен. ' + next : 'Форма отправлена. ' + next)
    } catch {
      onResult(request.kind === 'submit' ? 'Страница изменилась, закрыта или не ответила. Прежде чем отправлять форму снова, проверьте на сайте, не ушла ли она.' : 'Запрос устарел.')
    } finally { wait(false) }
  }
  const expires = new Date(review.expiresAt)
  const until = expires.toLocaleString('ru-RU', run ? { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' } :
    { hour: '2-digit', minute: '2-digit' })
  const label = request.kind === 'site' ? 'Разрешение сайта' : request.kind === 'signin' ? 'Вход на сайт' : 'Отправка формы'
  return <article className="decision-card" aria-label={label}>
    <header className="decision-source"><Chip>Встроенный браузер</Chip><span>{run ? 'Процесс «' + run.name + '»' : 'Агент в чате'}</span></header>
    {request.kind === 'signin' ? <>
      <h2>Войти на {review.site}?</h2>
      <p>Процесс ждёт вашего входа. Откройте вкладку процесса в «Обзоре» → «Браузер», войдите и нажмите «Готово, продолжить» там или здесь.</p>
      <p>Адрес · <code>{review.url}</code></p>
    </> : request.kind === 'site' ? <>
      <h2>Разрешить агенту сайт {review.site}?</h2>
      <p>Агент будет читать страницы этого сайта, переходить по ним и заполнять поля. Отправка форм по-прежнему ждёт вашего решения.</p>
      <p>Адрес · <code>{review.url}</code></p>
    </> : <>
      <h2>Отправить форму на {formSite(request.form) ?? review.site}?</h2>
      <p>Страница · <code>{review.url}</code></p>
      <p>Куда · <code>{request.form.method.toUpperCase()} {request.form.action}</code>{request.form.control && <> · кнопка «{request.form.control}»</>}</p>
      <div className="decision-draft">{request.form.fields.length ? request.form.fields.map((field, index) =>
        <p key={index}><strong>{field.label || field.name}</strong> · {field.secret ? 'скрыто' : field.value || '—'}</p>) : <p>Полей нет.</p>}</div>
      {request.screenshot && <Picture card={card} generation={generation} />}
      <p>Форма уйдёт один раз и только если страница не изменилась.</p>
    </>}
    <p>Запрос действует до {until}.{run && ' Если не ответить, прогон отменится.'}</p>
    <footer>
      <Button variant="primary" disabled={busy} onClick={() => void decide('approve')}>{request.kind === 'site' ? 'Разрешить сайт' :
        request.kind === 'signin' ? 'Готово, продолжить' : 'Отправить форму'}</Button>
      <Button variant="text" disabled={busy} onClick={() => void decide('reject')}>{run ? 'Отклонить и отменить прогон' : 'Отклонить'}</Button>
    </footer>
  </article>
}
