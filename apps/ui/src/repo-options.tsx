import { useState, type ReactNode } from 'react'
import { Button, Field, Notice, Rows, Switch } from '@flow/design-system'
import type { CommandKind, RepositoryCommands } from '@flow/shared'
import { refusalOf } from './branches'
import { api, useKept, useView, type Repo } from './repo-data'

export const commandNames: Record<CommandKind, string> = { setup: 'Подготовить', build: 'Собрать', test: 'Проверить' }
const labels: Record<CommandKind, string> = { setup: 'Подготовка: зависимости и настройки', build: 'Сборка', test: 'Проверка: тесты' }
const kinds = ['setup', 'build', 'test'] as const

export function OptionsTab({ repo, children }: { repo: Repo; children?: ReactNode }) {
  const { branches: { data, busy, act }, info } = repo
  const [failed, setFailed] = useState(false)
  return <div className="repo-options">
    <Rows title="Доступ">
      <Switch label="Код не покидает периметр" checked={data?.perimeter ?? true} disabled={!data || busy}
        hint={data?.perimeter ?? true ? 'Codex не видит код этого репозитория. Вы работаете в копиях веток сами.' :
          'В сессии чата в ветке Codex читает и меняет файлы её копии и запускает команды без сети. Коммит и отправка остаются за вами.'}
        onChange={perimeter => void act(() => api().repos.perimeter({ ...repo.ref, perimeter })).then(value => setFailed(!value))} />
    </Rows>
    {failed && <Notice kind="error">Не удалось сохранить. Попробуйте ещё раз.</Notice>}
    {data && <Commands key={repo.node.id} repo={repo} saved={data.commands} />}
    <dl className="repo-facts">
      <dt>Папка</dt><dd><code>{info.place}</code></dd>
      <dt>Удалённый адрес</dt><dd>{info.remote ? <code>{info.remote}</code> : 'Не задан'}</dd>
    </dl>
    {children}
  </div>
}

function Commands({ repo, saved }: { repo: Repo; saved: RepositoryCommands }) {
  const { act, busy } = repo.branches
  const none = kinds.every(kind => saved[kind] === null)
  // Files of the repository may speak for a command. It is only a filled field: nothing runs until the person saves it.
  const hints = useView('hints', () => api().repos.commandHints(repo.ref)).value
  const [typed, type] = useKept<Partial<Record<CommandKind, string>>>('commands ' + repo.folder.id + repo.node.id, {})
  const [notice, setNotice] = useState<{ kind: 'info' | 'error'; text: string }>()
  const text = (kind: CommandKind) => typed[kind] ?? saved[kind] ?? (none ? hints?.[kind][0] ?? '' : '')
  const next = Object.fromEntries(kinds.map(kind => [kind, text(kind).trim() || null])) as RepositoryCommands
  const changed = kinds.some(kind => next[kind] !== saved[kind])
  const suggested = none && kinds.some(kind => typed[kind] === undefined && !!hints?.[kind][0])
  async function save() {
    const value = await act(() => api().repos.commands({ ...repo.ref, ...next }))
    const refused = refusalOf(value)
    setNotice(refused ? { kind: 'error', text: refused } : { kind: 'info', text: 'Команды сохранены. Кнопки для них — в «Терминале».' })
    if (!refused) type({})
  }
  return <form className="repo-commands" aria-labelledby="repo-commands" onSubmit={event => { event.preventDefault(); void save() }}>
    <h3 id="repo-commands">Команды</h3>
    <p className="repos-quiet">Выполняются в терминале копии ветки с вашими правами.{suggested && ' Поля заполнены по файлам репозитория: проверьте и сохраните.'}</p>
    {kinds.map(kind => <label key={kind} className="repo-field"><span>{labels[kind]}</span>
      <Field className="command-field" value={text(kind)} maxLength={1000} spellCheck={false} list={'hints-' + kind} onChange={event => { setNotice(undefined); type({ ...typed, [kind]: event.target.value }) }} />
      <datalist id={'hints-' + kind}>{hints?.[kind].map(hint => <option key={hint} value={hint} />)}</datalist></label>)}
    {notice && <Notice kind={notice.kind}>{notice.text}</Notice>}
    <Button type="submit" variant="tonal" disabled={busy || !changed}>Сохранить команды</Button>
  </form>
}
