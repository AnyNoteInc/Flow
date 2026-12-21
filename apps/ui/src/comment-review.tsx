import { useEffect, useState } from 'react'
import { jiraIssueKey, type CommentFailure, type IssueComment } from '@flow/shared'
import { Button, Chip, Field } from '@flow/design-system'

export function useCommentCards(generation?: number) {
  const [data, set] = useState<{ generation: number; items: IssueComment[] }>()
  useEffect(() => {
    const api = window.flow
    if (!api || generation === undefined) return
    let serial = 0
    const refresh = () => {
      const ticket = ++serial
      void api.inbox.comments({ generation }).then(items => {
        if (ticket === serial) set({ generation, items })
      }, () => { if (ticket === serial) set(undefined) })
    }
    const stop = api.on('comments.changed', refresh)
    refresh()
    return () => { serial++; stop() }
  }, [generation])
  return data && data.generation === generation ? data.items : []
}

const states = { pending: 'Ожидает решения', applying: 'Отправляем', approved: 'Отправлен', rejected: 'Отклонён', failed: 'Не отправлен' }
const maybe = ' Комментарий мог уже появиться: проверьте задачу. Повтор без правки не создаст второй.'
const reasons: Record<CommentFailure, string> = {
  address: 'Jira не нашла задачу. Проверьте ключ и проекты в подключении.',
  certificate: 'Сертификат Jira не прошёл проверку. Проверьте подключение.',
  credentials: 'Jira не приняла вход. Обновите токен или пароль в подключении.',
  permissions: 'В Jira не хватает прав, чтобы комментировать эту задачу.',
  unreachable: 'Jira не ответила.' + maybe,
  unconfirmed: 'Jira не подтвердила, что приняла комментарий.' + maybe,
  interrupted: '«Поток» закрылся во время отправки.' + maybe,
  incompatible: 'Jira ответила не так, как ожидалось.',
  conflict: 'Jira отклонила комментарий. Попробуйте ещё раз.',
}

export function CommentReview({ card, generation, onResult }: { card: IssueComment; generation: number; onResult: (text: string) => void }) {
  const { id, version, digest, issue, comment, status } = card
  const [busy, wait] = useState(false)
  const [error, fail] = useState(false)
  const [draft, edit] = useState<{ issue: string; comment: string }>()
  const open = status === 'pending' || status === 'failed'
  const valid = !!draft?.comment.trim() && jiraIssueKey.safeParse(draft.issue).success
  async function decide(decision: 'approve' | 'reject' | 'edit') {
    if (!window.flow || busy || (decision === 'edit' && !draft)) return
    fail(false); wait(true)
    try {
      const at = { generation, id, version, digest }
      await window.flow.inbox.decideComment(decision === 'edit' ? { ...at, decision, issue: draft!.issue, comment: draft!.comment.trim() } : { ...at, decision })
      if (decision === 'edit') edit(undefined)
      else onResult(decision === 'approve' ? 'Отправляем комментарий в ' + issue + '.' : 'Комментарий отклонён.')
    } catch { fail(true) } finally { wait(false) }
  }
  return <article className="decision-card" aria-label={'Комментарий в Jira · ' + issue}>
    <header className="decision-source"><Chip>Jira</Chip><span>{issue} · {states[status]}</span>
      <time dateTime={card.createdAt}>{new Date(card.createdAt).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</time></header>
    <h2>{status === 'approved' ? 'Комментарий в ' + issue : 'Добавить комментарий в ' + issue + '?'}</h2>
    {draft ? <form className="decision-editor" onSubmit={event => { event.preventDefault(); if (valid) void decide('edit') }}>
      <label>Ключ задачи<Field value={draft.issue} onChange={event => edit({ ...draft, issue: event.target.value.trim().toUpperCase() })} /></label>
      <label>Текст комментария<textarea rows={5} maxLength={4000} required value={draft.comment}
        onChange={event => edit({ ...draft, comment: event.target.value })} /></label>
      <footer><Button type="submit" variant="primary" disabled={busy || !valid}>Сохранить</Button>
        <Button variant="text" disabled={busy} onClick={() => edit(undefined)}>Отмена</Button></footer>
    </form> : <div className="decision-draft"><p>{comment}</p></div>}
    {status === 'failed' && <p role="alert">{reasons[card.reason ?? 'incompatible']}</p>}
    {error && <p role="alert">Не удалось сохранить решение. Проверьте ключ задачи, проекты подключения Jira и текст.</p>}
    {open && !draft && <>
      <p className="decision-hint">Комментарий увидят все, кому доступна задача. Он появится от имени владельца подключения Jira.</p>
      <footer>
        <Button variant="primary" disabled={busy} onClick={() => void decide('approve')}>{status === 'failed' ? 'Повторить отправку' : 'Отправить'}</Button>
        <Button disabled={busy} onClick={() => edit({ issue, comment })}>Править</Button>
        <Button variant="text" disabled={busy} onClick={() => void decide('reject')}>Отклонить</Button>
      </footer>
    </>}
    <div className="run-links"><a className="run-link" href={'#/processes?run=' + card.runId}>Открыть прогон</a></div>
  </article>
}

/** After a merge request of a company repository: a comment with its link for a Jira issue. */
export function ProposeComment({ runId, generation }: { runId: string; generation: number }) {
  const [issue, write] = useState('')
  const [state, set] = useState<'idle' | 'busy' | 'failed'>('idle')
  return <form className="mr-prepare" onSubmit={event => {
    event.preventDefault()
    set('busy')
    window.flow?.inbox.proposeComment({ generation, runId, issue }).then(() => { location.hash = '#/inbox' }, () => set('failed'))
  }}>
    <p>Этот текст можно добавить комментарием в задачу Jira. Перед отправкой понадобится отдельное одобрение.</p>
    <Field aria-label="Ключ задачи Jira" placeholder="PAY-12" value={issue} onChange={event => { write(event.target.value.trim().toUpperCase()); set('idle') }} />
    <Button type="submit" variant="tonal" disabled={state === 'busy' || !jiraIssueKey.safeParse(issue).success}>Подготовить комментарий</Button>
    {state === 'failed' && <p role="alert">Не удалось подготовить комментарий. Проверьте ключ задачи и проекты в подключении Jira.</p>}
  </form>
}
