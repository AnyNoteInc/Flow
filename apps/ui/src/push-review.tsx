import { useEffect, useState } from 'react'
import type { BranchPushCard } from '@flow/shared'
import { Button, Chip } from '@flow/design-system'
import { statusNames } from './chat-panel'

export type PushItem = BranchPushCard & { createdAt: string }

// S7-11: a branch of the person's own repository waits here before it goes to its remote.
export function usePushCards(generation?: number) {
  const [data, set] = useState<{ generation: number; items: PushItem[] }>()
  useEffect(() => {
    const api = window.flow
    if (!api || generation === undefined) return
    let serial = 0
    const refresh = () => {
      const ticket = ++serial
      void api.inbox.pushes({ generation }).then(items => {
        if (ticket === serial) set({ generation, items: items.map(card => ({ ...card, createdAt: card.push.createdAt })) })
      }, () => { if (ticket === serial) set(undefined) })
    }
    const stop = api.on('inbox.pushes', refresh)
    refresh()
    return () => { serial++; stop() }
  }, [generation])
  return data && data.generation === generation ? data.items : []
}

const outcomes = {
  pushed: 'Ветка отправлена.',
  rejected: 'Отправка отклонена.',
  stale: 'Ветка или удалённый адрес изменились после запроса. Ничего не отправлено: создайте запрос заново.',
} as const

/** S8-12: what the server gets besides the listed commits, and whether it has the branch: as of the person's last `git fetch`. */
export const serverSays = { new: 'Такой ветки на сервере нет: она появится.', update: 'Такая ветка на сервере есть: коммиты добавятся к ней.',
  diverged: 'В ветке на сервере есть коммиты, которых нет здесь: Git, скорее всего, откажет. «Поток» их не перезаписывает.' } as const
export function PushApproval({ card, generation, onResult }: { card: PushItem; generation: number; onResult: (result: string) => void }) {
  const [busy, wait] = useState(false)
  const { id, version, digest, push } = card
  async function decide(decision: 'approve' | 'reject') {
    if (!window.flow || busy) return
    wait(true)
    try {
      const outcome = await window.flow.inbox.decidePush({ generation, id, version, digest, decision })
      onResult(outcome.state === 'failed' ? 'Не удалось отправить ветку' + (outcome.reason ? ': ' + outcome.reason : '.') : outcomes[outcome.state])
    } catch { onResult('Запрос устарел.') } finally { wait(false) }
  }
  return <article className="decision-card" aria-label="Отправка ветки">
    <header className="decision-source"><Chip>Репозиторий</Chip><span>{push.repository}</span></header>
    <h2>Отправить ветку {push.name}?</h2>
    <p>Куда · <code>{push.remote}</code></p>
    <p>Основа · {push.base} · коммит <code>{push.commit.slice(0, 8)}</code></p>
    <section className="decision-draft" aria-label="Коммиты">
      {push.commits.map(commit => <p key={commit.id}><code>{commit.id.slice(0, 8)}</code> {commit.subject || 'Без описания'}</p>)}
      {push.total.commits > push.commits.length && <p><strong>Показаны {push.commits.length} из {push.total.commits} коммитов.</strong> Уйдут все.</p>}
    </section>
    {!!push.hidden && <p><strong>Вместе с ними уйдут коммиты основы, которых нет на сервере: {push.hidden}.</strong></p>}
    {push.hidden === null && <p>Сколько ещё коммитов основы уйдёт вместе с ними, узнать не удалось.</p>}
    {push.server && <p>{serverSays[push.server]} Сведения о сервере на момент вашего последнего <code>git fetch</code>.</p>}
    <p>Файлов изменено: {push.total.files}{push.total.files > push.files.length && <> · показаны первые {push.files.length}</>}</p>
    {push.files.length > 0 && <ul className="repos-changes" aria-label="Файлы">{push.files.map(file => <li key={file.path}>
      <span className="file-status" data-status={file.status} title={statusNames[file.status][1]}>{statusNames[file.status][0]}</span>
      <code>{file.path}</code>
    </li>)}</ul>}
    <p>«Поток» отправит именно этот коммит, вашими настройками входа в Git. Если ветка изменится, запрос устареет.</p>
    <footer>
      <Button variant="primary" disabled={busy} onClick={() => void decide('approve')}>Отправить ветку</Button>
      <Button variant="text" disabled={busy} onClick={() => void decide('reject')}>Отклонить</Button>
    </footer>
  </article>
}
