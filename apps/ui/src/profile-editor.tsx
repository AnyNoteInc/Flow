import { useEffect, useRef, useState } from 'react'
import { Button, Chip, Field, Option, Select } from '@flow/design-system'
import type { ProfileAction, ProfileCard, ProfileInfo, ProfileRow, RequestResult } from '@flow/shared'
import { useOwnerGeneration } from './owner'
import './profile-editor.css'

export const profileLabels = {
  builtin: 'Встроен', plain: 'Без скриптов', pending: 'Нужно подтверждение',
  approved: 'Подтверждён', revoked: 'Отключён', invalid: 'Ошибка файла',
}
type Kind = ProfileRow['kind']
const labels = profileLabels
export const profileTypes = { profile: 'Профиль', skill: 'Скилл' }
const types = profileTypes
export const originNames = { 'built-in': 'Встроенный', user: 'Ваш файл', team: 'Набор команды', repo: 'Проект' }
export const identity = (row: Pick<ProfileRow, 'name' | 'kind'>) => row.kind + '/' + row.name
const ref = ({ digest, revision, path }: ProfileRow) => ({ digest, revision, path })
type Edit = { kind: Kind; name: string; markdown: string; previous?: ProfileRow }
const initial = (kind: Kind) => kind === 'profile'
  ? '---\nname: triage\ntitle: Разбор обращения\nmodel: default\nskills: []\nmcp: []\nsandbox: read-only\ncomputer_use: false\n---\nУкажи проверенные факты и источник.\n'
  : '---\nname: checklist\ndescription: Проверка результата\n---\nПроверь источник каждого вывода.\n'

/** `rights: false` leaves the profile's rights to the «Права» block of the «Расширения» details. */
export function Summary({ item, rights = true }: { item: ProfileCard; rights?: boolean }) {
  const { row, details, files } = item
  return <>
    <div className="preference-actions">
      <h3>{details?.kind === 'profile' ? details.title : row.name}</h3>
      <Chip>{labels[row.status]}</Chip>
    </div>
    <p className="preference-caption">{originNames[row.origin.kind]} · <code>{row.path}</code> · Версия {row.revision}</p>
    {row.note && <p role="alert">{row.note}</p>}
    {rights && details?.kind === 'profile' && <ProfileRights details={details} />}
    {details?.kind === 'skill' && <p>{details.description}</p>}
    {details && <pre>{details.instructions}</pre>}
    {files.filter(file => !file.directory || file.path.toLowerCase().endsWith('/scripts')).map(file => file.directory
      ? <p key={file.path}>Папка скриптов · <code>{file.path}</code></p>
      : <details key={file.path}><summary><code>{file.path}</code> · {file.digest.slice(0, 12)}</summary><pre>{file.text}</pre></details>)}
    {row.scripted && <p>Скрипты можно прочитать. Учебный режим не исполняет их.</p>}
  </>
}

export function ProfileRights({ details }: { details: ProfileInfo }) {
  return <dl className="profile-fields">
    <dt>Модель</dt><dd>{details.model ?? 'Из настроек роли'}</dd>
    <dt>Песочница</dt><dd>{details.sandbox === 'read-only' ? 'Только чтение' : 'Запись в рабочей копии'}</dd>
    <dt>Computer Use</dt><dd>{details.computerUse ? 'Запрошен · только с разрешением' : 'Выключен для роли'}</dd>
    <dt>Скиллы</dt><dd>{details.skills.join(', ') || 'Не выбраны'}</dd>
    <dt>MCP</dt><dd>{details.mcp.join(', ') || 'Нет внешних серверов'}</dd>
  </dl>
}

/**
 * The profiles and skills of the training profile with the actions on them. The chosen row is the caller's state:
 * a select in the settings, `?id=` in «Расширения». Without a generation nothing is read: the live build has no
 * profile service, and Codex there gets only what it got before (S7-12).
 */
export function useProfileBrowser(generation: number | undefined, project: string | undefined,
  active: string | undefined, choose: (id: string) => void, kind?: Kind) {
  const [list, set] = useState<RequestResult<'profiles.list'>>()
  const [item, show] = useState<ProfileCard>()
  const [draft, edit] = useState<Edit>()
  const [revision, refresh] = useState(0)
  const [busy, wait] = useState(false)
  const [error, fail] = useState('')
  // The id the last loaded list was read for: until it matches, a missing id may still be on its way.
  const [loadedFor, loaded] = useState<string>()
  const [message, notify] = useState('')
  const ticket = useRef(0)
  useEffect(() => {
    const api = window.flow
    if (!api || generation === undefined) return
    const load = async () => {
      const sequence = ++ticket.current
      try {
        const next = await api.profiles.list({ generation, project })
        const row = next.rows.find(row => identity(row) === active) ?? next.rows.find(row => !kind || row.kind === kind)
        const details = row && await api.profiles.get({ generation, project, ref: ref(row) })
        if (sequence !== ticket.current) return
        set(next)
        loaded(active)
        show(details)
      } catch {
        if (sequence !== ticket.current) return
        show(undefined)
        fail('Не удалось прочитать профиль. Обновите список и проверьте доступ к проекту.')
      }
    }
    const stop = api.on('config.changed', () => void load())
    void load()
    return () => { stop(); ticket.current++ }
  }, [generation, project, active, revision, kind])
  async function submit(task: () => Promise<ProfileRow>, message: string) {
    if (busy) return
    wait(true); fail(''); notify('')
    try {
      const row = await task()
      edit(undefined)
      choose(identity(row))
      notify(message)
    } catch { fail('Не удалось применить изменение. Проверьте имя, модель, права и версию файла.') }
    finally { wait(false); refresh(n => n + 1) }
  }
  function review(row: ProfileRow, action: ProfileAction['action']) {
    if (generation === undefined) return
    void submit(() => window.flow!.profiles.review({ generation, project, ref: ref(row), action }),
      action === 'restore' ? 'Копия восстановлена. Проверьте её перед подтверждением.' :
        action === 'approve' ? 'Версия подтверждена для новых тредов.' : 'Доступ отключён.')
  }
  function save({ previous, kind, name, markdown }: Edit) {
    if (generation === undefined) return
    void submit(() => window.flow!.profiles.save({ generation, expected: previous ? ref(previous) : null, name, kind, markdown }),
      'Файл сохранён. Проверьте статус версии.')
  }
  const row = item?.row
  const conflict = draft && (draft.previous ? draft.previous.digest !== row?.digest || draft.previous.revision !== row?.revision
    : list?.rows.some(item => identity(draft) === identity(item)))
  function create(kind: Kind) {
    fail(''); notify('')
    edit({ kind, name: kind === 'skill' ? 'checklist' : 'triage', markdown: initial(kind) })
  }
  function pick(next: string) { fail(''); notify(''); show(undefined); choose(next) }
  return { list, loadedFor, item, row, draft, edit, busy, error, fail, message, notify, conflict, create, pick, review, save, refresh }
}
export type ProfileBrowser = ReturnType<typeof useProfileBrowser>

/** Messages, the editor of a draft and the card of the chosen row; with `only`, the card of that row alone. */
export function ProfileBody({ browser, project, rights, only }: { browser: ProfileBrowser; project?: string; rights?: boolean; only?: string }) {
  const { list, item, row, draft, edit, busy, error, fail, message, notify, conflict, review, save, refresh } = browser
  return <>
    {list?.errors.filter(row => /(?:agents|skills)\//.test(row.path) || row.path === 'state/codex/flow-threads').map((row, i) =>
      <p key={i} role="alert"><code>{row.path}</code> · Строка {row.line}. {row.message}</p>)}
    {error && <p role="alert">{error} <Button variant="text" onClick={() => { fail(''); refresh(n => n + 1) }}>Обновить</Button></p>}
    {message && <p role="status">{message}</p>}
    {draft ? <div className="preference-note">
      {!draft.previous && <Field aria-label="Имя файла без расширения" placeholder="Имя файла без расширения"
        value={draft.name} onChange={e => edit({ ...draft, name: e.target.value, markdown:
          draft.markdown.replace(/^name: .+$/m, () => 'name: ' + e.target.value) })} />}
      <label>Markdown · {types[draft.kind]}
        <textarea aria-label="Текст Markdown" spellCheck={false} maxLength={65536} rows={14} value={draft.markdown}
          onChange={e => edit({ ...draft, markdown: e.target.value })} />
      </label>
      <p>Имя в заголовке должно совпадать с именем файла. Доступные модели — default, fast, detailed.</p>
      {conflict && <p role="alert">Файл изменился или имя занято. Ваш текст сохранён в форме. Скопируйте его и откройте текущую версию.</p>}
      <div className="preference-actions">
        <Button variant="primary" disabled={!!conflict || busy || !draft.name || !draft.markdown} onClick={() => save(draft)}>Сохранить файл</Button>
        <Button disabled={busy} onClick={() => { fail(''); edit(undefined); refresh(n => n + 1) }}>Отменить правку</Button>
      </div>
    </div> : item && row && (only === undefined || identity(row) === only) && <article className="preference-note" aria-label={types[row.kind] + ' ' + row.name}>
      <Summary item={item} rights={rights} />
      <div className="preference-actions">
        {!project && item.markdown && <Button disabled={busy}
          onClick={() => { fail(''); notify(''); edit({ ...row, previous: row, markdown: item.markdown! }) }}>
          {row.origin.kind === 'user' ? 'Редактировать файл' : 'Создать свою копию'}</Button>}
        {row.canRestore && <Button disabled={busy} onClick={() => review(row, 'restore')}>Вернуть рабочую версию</Button>}
        {['pending', 'revoked'].includes(row.status) && <Button disabled={busy} variant="primary"
          onClick={() => review(row, 'approve')}>Подтвердить версию</Button>}
        {['pending', 'approved'].includes(row.status) && <Button disabled={busy} onClick={() => review(row, 'revoke')}>
          {row.status === 'pending' ? 'Отклонить версию' : 'Отозвать доступ'}</Button>}
      </div>
    </article>}
  </>
}

function Browser({ generation, project }: { generation: number; project?: string }) {
  const [active, choose] = useState<string>()
  const browser = useProfileBrowser(generation, project, active, choose)
  const { list, row, draft, busy, create, pick } = browser
  return <section className="repository-list profile-editor" aria-label="Профили и скиллы">
    <div className="preference-actions">
      <Select aria-label="Профиль или скилл" disabled={busy || !!draft} value={row ? identity(row) : ''}
        onChange={pick}>
        {list?.rows.map(entry => <Option value={identity(entry)} key={entry.path}>
          {types[entry.kind]} · {entry.name} · {labels[entry.status]}
        </Option>)}
      </Select>
      {!project && !draft && <><Button disabled={busy} onClick={() => create('profile')}>Новый профиль</Button>
        <Button disabled={busy} onClick={() => create('skill')}>Новый скилл</Button></>}
    </div>
    <ProfileBody browser={browser} project={project} />
  </section>
}

function useProjectFilter(generation: number) {
  const [projects, update] = useState<string[]>([])
  const [project, set] = useState('')
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let serial = 0
    const load = () => {
      const request = ++serial
      void api.repos.list({ generation }).then(data => {
        if (request === serial) update(data.projects.filter(row => row.availability === 'available').map(row => row.item.id))
      }, () => { if (request === serial) update([]) })
    }
    const stop = api.on('settings.accessChanged', load)
    load()
    return () => { serial++; stop() }
  }, [generation])
  const selected = projects.includes(project) ? project : undefined
  return { project: selected, control: projects.length > 0 && <label className="preference-row">
    <span>Контекст проекта<small>Для проекта нужна проверенная рабочая копия.</small></span>
    <Select aria-label="Контекст проекта" value={selected ?? ''} onChange={next => set(next)}>
      <Option value="">Общие настройки</Option>
      {projects.map(item => <Option key={item} value={item}>{item}</Option>)}
    </Select>
  </label> }
}

function Workspace({ generation }: { generation: number }) {
  const { project, control } = useProjectFilter(generation)
  return <>{control}<Browser generation={generation} project={project} key={project} /></>
}

export function ProfileEditor() {
  const generation = useOwnerGeneration()
  return generation !== undefined ? <Workspace key={generation} generation={generation} /> : null
}
