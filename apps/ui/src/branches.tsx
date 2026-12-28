import { useEffect, useRef, useState } from 'react'
import { Button, Dialog, Field, Menu, Notice, SearchSelect, Segmented, Textarea } from '@flow/design-system'
import type { BranchRefusal, KnownBranch, LocalAuthor, LocalBranch, LocalBranchesResult } from '@flow/shared'
import { ChangedFiles } from './diff'
import { unsavedIn } from './file-editor'
import { Check, ChevronRight, Code, Commit, Copy, GitBranch, History, MessageSquare, MoreVertical, Pencil, Search, Terminal, Trash2, Upload } from './icons'
import { copyText } from './markdown'
import { api, commits, copiesOf, files, plural, useKept, useView, ViewProblem, When, type Repo, type WorkSeed } from './repo-data'

// S7-11: Flow's branches of the person's own repository. Each lives in Flow's own clone with its working copy; the
// person's folder is only read. A commit stays in the clone, a push waits in «Входящие».
// S8-12: they are shown on the branches they came from, among every branch the repository has.

const refusals: Record<BranchRefusal, string> = {
  exists: 'Ветка с таким именем уже есть.',
  base: 'Этой ветки в репозитории больше нет. Обновите сведения.',
  limit: 'У репозитория уже 50 веток «Потока». Удалите лишние.',
  git: 'Git не смог выполнить действие. Обновите сведения и попробуйте ещё раз.',
  nothing: 'Отправлять нечего: в ветке нет новых коммитов.',
  remote: 'У репозитория нет адреса по HTTPS или SSH, куда «Поток» может отправить ветку.',
  pending: 'Запрос на отправку этой ветки уже ждёт решения во «Входящих».',
  missing: 'Репозитория или копии ветки нет на месте. Обновите сведения.',
  name: 'Git не примет такое имя. Уберите пробелы, «..» и знаки ~ ^ : ? * [ \\.',
  overlap: 'Такое имя мешает другой ветке: в Git нельзя держать рядом «fix» и «fix/refund». Выберите другое.',
  changes: 'В копии есть изменения без коммита. Сначала сделайте коммит.',
  conflict: 'Основа изменила те же строки, что и ветка. Ветка осталась как была: сведите изменения в терминале.',
  author: 'Укажите имя и почту автора: ими подписывается слияние.',
  partial: 'В вашей папке репозиторий скачан не целиком. Скачайте недостающее в своём Git и попробуйте ещё раз.',
  time: 'Git не успел закончить. Попробуйте ещё раз.',
  secret: 'Похоже, в команде есть токен или пароль. «Поток» такое не сохраняет: возьмите значение из переменной окружения.',
  other: 'Здесь теперь другой репозиторий, а ветки «Потока» остались от прежнего. Верните прежний или удалите эти ветки. Codex код не видит.',
}
/** Why it did not work, or undefined when it did. */
export const refusalOf = (value: LocalBranchesResult | undefined) => !value ? 'Не получилось. Попробуйте ещё раз.' : value.refused && refusals[value.refused]

/** Flow's branches of the repository, read from the core; every change returns the new list. */
export function useBranches({ generation, folder, node }: { generation: number; folder: string; node: string }) {
  const [data, set] = useState<LocalBranchesResult>()
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [serial, reload] = useState(0)
  // An answer to an older question does not replace the newer list.
  const asked = useRef(0)
  useEffect(() => {
    let live = true
    const read = () => {
      const ticket = ++asked.current
      Promise.resolve().then(() => api().repos.branches({ generation, folder, node }))
        .then(value => { if (live && ticket === asked.current) { set(value); setFailed(false) } }, () => { if (live && ticket === asked.current) setFailed(true) })
    }
    read()
    const stop = window.flow?.on('inbox.pushes', read)
    return () => { live = false; stop?.() }
  }, [generation, folder, node, serial])
  async function act(work: () => Promise<LocalBranchesResult>) {
    setBusy(true)
    try {
      const value = await work()
      asked.current++
      set(value)
      setFailed(false)
      return value
    } catch { return undefined } finally { setBusy(false) }
  }
  return { data, failed, busy, act, reload: () => reload(value => value + 1) }
}

/** «Работать в ветке»: a copy of a branch the repository has, under a new name or its own. */
export function WorkDialog({ repo, seed, onClose }: { repo: Repo; seed: WorkSeed; onClose: () => void }) {
  const { info, branches: { data, busy, act } } = repo
  const known = repo.refs.value?.branches.filter(branch => branch.usable) ?? []
  const [chosen, choose] = useState(seed.branch)
  const branch = known.find(item => item.name === chosen) ?? known.find(item => item.current) ?? known[0]
  const [mode, setMode] = useState<'new' | 'same'>('new')
  const [name, setName] = useState('')
  const [problem, setProblem] = useState<string>()
  const copies = branch ? copiesOf(branch, data?.branches ?? []).filter(item => item.state === 'ready') : []
  const own = branch?.remote?.branch ?? branch?.name ?? ''
  // The window opens on its first control; the one thing to type here is the name.
  const field = useRef<HTMLInputElement>(null)
  useEffect(() => field.current?.focus(), [!branch])
  const enter = (id: string) => {
    repo.go(seed.path ? { tab: 'code', copy: id, code: { source: { kind: 'copy', id }, path: seed.path } } : { tab: 'branches', copy: id })
    onClose()
  }
  async function start() {
    if (!branch) return
    setProblem(undefined)
    const value = await act(() => api().repos.createBranch({ ...repo.ref, name: mode === 'new' ? name.trim() : own, base: own, ...branch.remote && { remote: branch.remote.name } }))
    if (value?.created) enter(value.created); else setProblem(refusalOf(value))
  }
  return <Dialog title="Работать в ветке" onClose={onClose} busy={busy} onSubmit={() => void start()} actions={<>
    <Button variant="text" disabled={busy} onClick={onClose}>Отмена</Button>
    <Button variant="primary" type="submit" disabled={busy || !branch || (mode === 'new' && !name.trim())}>{busy ? 'Копируем…' : 'Начать'}</Button></>}>
    <p>«Поток» сделает у себя копию ветки: в ней можно править файлы, собирать и делать коммиты. Ваша папка и её Git остаются как есть.</p>
    {!repo.refs.value && !repo.refs.reason ? <p className="repos-quiet" role="status">Читаем ветки…</p> : <ViewProblem view={repo.refs} />}
    {branch && <>
      <div className="repo-field"><span id="work-from">От какой ветки</span>
        <SearchSelect aria-labelledby="work-from" className="flow-field" value={branch.name} search="Найти ветку" empty="Такой ветки нет" onChange={choose} disabled={busy}
          options={known.map(item => ({ value: item.name, label: item.name, ...item.kind === 'remote' && { description: 'только на сервере' } }))} /></div>
      <Segmented label="Как работать" value={mode} disabled={busy} onChange={setMode} options={[{ value: 'new', label: 'Новая ветка' }, { value: 'same', label: 'Продолжить эту' }]} />
      {mode === 'new' && <label className="repo-field"><span>Имя новой ветки</span>
        <Field value={name} maxLength={255} placeholder="fix/refund" spellCheck={false} ref={field} disabled={busy} onChange={event => setName(event.target.value)} /></label>}
      {copies.length > 0 && <div className="work-copies"><p>От этой ветки уже есть копии:</p>
        {copies.map(copy => <Button key={copy.id} variant="text" disabled={busy} onClick={() => enter(copy.id)}><GitBranch size={20} />Открыть {copy.name}</Button>)}</div>}
      {info.branch === branch.name && info.changes.files.length > 0 && <p className="repos-quiet">
        В вашей папке без коммита {files(info.changes.files.length)}. В копию они не попадут.</p>}
    </>}
    {problem && <Notice kind="error">{problem}</Notice>}
  </Dialog>
}

/** The branch the others are counted against, or the person's own one that follows it. */
const isBase = (branch: KnownBranch, base: string | null) => base !== null && (base === branch.name || base === branch.upstream)
/** «впереди на 2, позади на 1» in signs, with the words for whoever asks. */
function Distance({ branch, base }: { branch: KnownBranch; base: string | null }) {
  if (!branch.base || !base || isBase(branch, base)) return null
  const { ahead, behind } = branch.base
  const words = ahead || behind ? [ahead && 'впереди на ' + ahead, behind && 'позади на ' + behind].filter(Boolean).join(', ') : 'совпадает'
  return <span className="branch-distance" title={`Против ${base}: ${words}`} aria-label={`Против ${base}: ${words}`} role="img">{[ahead && '↑' + ahead, behind && '↓' + behind].filter(Boolean).join(' ') || '='}</span>
}

export function BranchesTab({ repo }: { repo: Repo }) {
  const { branches, serial, ref } = repo
  const [query, setQuery] = useState('')
  const [asked, ask] = useState('')
  useEffect(() => { const timer = setTimeout(() => ask(query.trim()), 200); return () => clearTimeout(timer) }, [query])
  // Files may have changed in a copy since: the tab reads the copies again when it opens.
  useEffect(() => { branches.reload() }, [])
  const view = useView('refs ' + asked, () => api().repos.refs({ ...ref, query: asked }), serial)
  // How far the branches went takes a walk of the history: the list does not wait for it.
  const counted = useView(view.value && 'counts ' + asked, () => api().repos.refs({ ...ref, query: asked, counts: true }), serial)
  const known = (counted.value ?? view.value)?.branches ?? []
  const copies = branches.data?.branches ?? []
  const shown = known.map(branch => ({ branch, copies: copiesOf(branch, copies) }))
  const words = asked.toLowerCase().split(/\s+/)
  const placed = new Set(shown.flatMap(row => row.copies.map(copy => copy.id)))
  // Their branch is gone, or the search did not find it: a copy is never lost from sight. Before the branches are read nobody
  // can tell, and a copy that moves to its branch a moment later would drop what the person has open in it.
  const alone = !view.value && !view.reason ? [] : copies.filter(copy => !placed.has(copy.id) && words.every(word => copy.name.toLowerCase().includes(word)))
  const local = shown.filter(row => row.branch.kind === 'local'), remote = shown.filter(row => row.branch.kind === 'remote')
  const list = (rows: typeof shown) => <ul className="branch-list">{rows.map(row => <BranchRow key={row.branch.name} repo={repo} branch={row.branch} base={view.value?.base ?? null} copies={row.copies} />)}</ul>
  return <div className="branches">
    <label className="branch-search"><Search size={20} />
      <Field type="search" aria-label="Найти ветку" placeholder="Найти ветку" value={query} maxLength={200} spellCheck={false} onChange={event => setQuery(event.target.value)} /></label>
    {branches.failed && <Notice kind="warning" action={<Button variant="text" onClick={branches.reload}>Повторить</Button>}>Не удалось прочитать копии веток «Потока».</Notice>}
    <ViewProblem view={view} />
    {alone.length > 0 && <section aria-label="Копии в «Потоке»"><h3>Копии в «Потоке»</h3>
      <ul className="branch-list">{alone.map(copy => <li key={copy.id}><CopyRow repo={repo} copy={copy} /></li>)}</ul></section>}
    {!view.value && !view.reason && <p className="repos-quiet" role="status">Читаем ветки…</p>}
    {view.value && !known.length && !alone.length && <p className="repos-quiet">{asked ? 'Таких веток нет.' : 'Веток пока нет: сделайте первый коммит в своём Git.'}</p>}
    {local.length > 0 && list(local)}
    {remote.length > 0 && <section aria-label="Только на сервере"><h3>Только на сервере</h3>{list(remote)}</section>}
    {view.value && view.value.total > known.length && <p className="repos-quiet">Показаны {known.length} из {view.value.total}. Найдите нужную по имени.</p>}
    {view.value?.fetched && <p className="repos-quiet">Сведения о сервере на момент вашего последнего git fetch: <When date={view.value.fetched} />.</p>}
  </div>
}

function BranchRow({ repo, branch, base, copies }: { repo: Repo; branch: KnownBranch; base: string | null; copies: LocalBranch[] }) {
  const { name, track } = branch
  const state = [isBase(branch, base) && 'основная', branch.gone && 'на сервере удалена', !!track?.ahead && 'не отправлено: ' + track.ahead, !!track?.behind && 'не забрано: ' + track.behind].filter(Boolean).join(' · ')
  return <li>
    <div className="branch-row">
      <GitBranch size={20} />
      <div>
        <p><code>{name}</code>{branch.current && <small className="branch-current">сейчас в папке</small>}{state && <small>{state}</small>}</p>
        <small><span>{branch.subject || 'Без описания'}</span><span>{branch.author}</span><When date={branch.date} /></small>
      </div>
      <Distance branch={branch} base={base} />
      <Button variant="icon" aria-label={'Код ветки ' + name} title="Код" onClick={() => repo.go({ tab: 'code', code: { source: { kind: 'branch', name } } })}><Code size={20} /></Button>
      <Button variant="icon" aria-label={'История ветки ' + name} title="История" onClick={() => repo.go({ tab: 'history', history: { from: { commit: branch.commit, name } } })}><History size={20} /></Button>
      {branch.usable && <Button variant="icon" aria-label={'Работать в ветке ' + name} title="Работать в ветке" onClick={() => repo.work({ branch: name })}><Pencil size={20} /></Button>}
    </div>
    {copies.map(copy => <CopyRow key={copy.id} repo={repo} copy={copy} />)}
  </li>
}

/** One of Flow's copies: what it holds in a line, and once open everything that can be done with it. */
function CopyRow({ repo, copy }: { repo: Repo; copy: LocalBranch }) {
  const open = repo.at.copy === copy.id
  const state = copy.state === 'missing' ? 'копии нет на месте' : [copy.ahead ? commits(copy.ahead) : 'без своих коммитов',
    copy.changes === null ? 'Git не смог перечислить изменения' : copy.changes > 0 && plural(copy.changes, 'изменение', 'изменения', 'изменений') + ' без коммита',
    copy.pending ? 'ждёт решения во «Входящих»' : copy.pushed && 'отправлена'].filter(Boolean).join(' · ')
  return <section className="copy" aria-label={'Копия ' + copy.name}>
    <button type="button" className="copy-row" aria-expanded={open} onClick={() => repo.go({ copy: open ? undefined : copy.id })}>
      <ChevronRight size={20} /><span><code>{copy.name}</code><small>Копия в «Потоке» · {state}</small></span>
    </button>
    {open && <CopyPanel repo={repo} copy={copy} />}
  </section>
}

function CopyPanel({ repo, copy }: { repo: Repo; copy: LocalBranch }) {
  const { branches: { data, busy, act } } = repo
  const ref = { ...repo.ref, branch: copy.id }
  const [message, setMessage] = useKept('message ' + copy.id, '')
  const [author, setAuthor] = useState<LocalAuthor>(data?.author ?? { name: '', email: '' })
  const [signing, sign] = useState(!data?.author)
  const [notice, setNotice] = useState<{ kind: 'info' | 'error'; text: string }>()
  const [asking, askRemoval] = useState(false)
  const [copied, setCopied] = useState(false)
  const ready = copy.state === 'ready'
  const changes = useView(ready ? 'changes ' + copy.head : undefined, () => api().repos.branchChanges(ref), repo.serial + (copy.changes ?? 0))
  const signed = { name: author.name.trim(), email: author.email.trim() }
  const say = (value: LocalBranchesResult | undefined, done: string) => { const refused = refusalOf(value); setNotice(refused ? { kind: 'error', text: refused } : { kind: 'info', text: done }) }
  async function commit() {
    const value = await act(() => api().repos.commit({ ...ref, message: message.trim(), author: signed }))
    say(value, 'Коммит сделан в копии ветки ' + copy.name + '.')
    if (value?.committed) setMessage('')
  }
  async function update() {
    const value = await act(() => api().repos.updateBranch({ ...ref, ...signed.name && signed.email && { author: signed } }))
    if (value?.refused === 'author') sign(true)
    say(value, 'Новые коммиты ветки ' + copy.base + ' теперь в копии.')
  }
  async function start() {
    try {
      const state = await api().chat.state('main')
      await api().chat.route({ threadId: 'main', generation: state.generation, route: { kind: 'branch', branch: copy.id, name: copy.name, repository: repo.node.name } })
      location.hash = '#/overview'
    } catch { setNotice({ kind: 'error', text: 'Не удалось начать сессию. Попробуйте ещё раз.' }) }
  }
  const drafts = unsavedIn(copy.id), listed = changes.value?.files ?? []
  const committable = listed.some(file => !file.nested)
  return <div className="copy-panel">
    {ready ? <div className="repos-actions">
      <Button variant="tonal" onClick={() => repo.go({ tab: 'code', code: { source: { kind: 'copy', id: copy.id } } })}><Code size={20} />Код</Button>
      <Button variant="tonal" onClick={() => repo.go({ tab: 'terminal' })}><Terminal size={20} />Терминал</Button>
      {data?.perimeter === false && <Button variant="tonal" onClick={() => void start()}><MessageSquare size={20} />Сессия с Codex</Button>}
      <Menu label={'Ещё о копии ' + copy.name} icon={<MoreVertical size={20} />} disabled={busy} actions={[
        ...signing ? [] : [{ label: 'Изменить автора коммитов', icon: <Pencil size={20} />, onSelect: () => sign(true) }],
        { label: 'Удалить копию', icon: <Trash2 size={20} />, danger: true, onSelect: () => askRemoval(true) }]} />
    </div> : <Notice kind="warning" action={<Button variant="text" disabled={busy} onClick={() => askRemoval(true)}>Удалить</Button>}>
      Папки с этой копией нет на месте. Открыть её нельзя, можно только удалить запись о ней.</Notice>}
    {ready && data?.perimeter && <p className="repos-quiet">Codex не видит код этого репозитория: сессию в ветке начать нельзя. <button type="button" className="repo-link"
      onClick={() => repo.go({ tab: 'options' })}>Изменить в «Параметрах»</button></p>}
    {ready && copy.outdated && <Notice action={<Button variant="text" disabled={busy} onClick={() => void update()}>Забрать</Button>}>
      В ветке <code>{copy.base}</code> есть новые коммиты.</Notice>}
    {notice && <Notice kind={notice.kind}>{notice.text}</Notice>}
    {ready && <ViewProblem view={changes} />}
    {listed.length > 0 && <section aria-label="Изменения копии"><h4>Изменения</h4>
      <ChangedFiles label="Изменённые файлы копии" files={listed} serial={repo.serial + (copy.changes ?? 0)} read={path => api().repos.branchDiff({ ...ref, path })} />
      {changes.value?.truncated && <p className="repos-quiet">Показаны не все файлы. В коммит войдут все.</p>}</section>}
    {drafts.length > 0 && <Notice kind="warning">Не сохранено в редакторе: {drafts.join(', ')}. В коммит это не войдёт.</Notice>}
    {ready && signing && <div className="branch-author">
      <label className="repo-field"><span>Автор</span><Field value={author.name} maxLength={200} onChange={event => setAuthor({ ...author, name: event.target.value })} /></label>
      <label className="repo-field"><span>Почта</span><Field type="email" value={author.email} maxLength={254} onChange={event => setAuthor({ ...author, email: event.target.value })} /></label>
    </div>}
    {committable && <form className="branch-commit" onSubmit={event => { event.preventDefault(); void commit() }}>
      <label className="repo-field"><span>Сообщение коммита</span>
        <Textarea rows={2} maxLength={2000} value={message} onChange={event => setMessage(event.target.value)} /></label>
      <div className="repos-actions"><Button type="submit" variant="tonal" disabled={busy || !message.trim() || !signed.name || !signed.email}><Commit size={20} />Сделать коммит</Button>
        {!signing && <small>Автор: {author.name}</small>}</div>
    </form>}
    {ready && copy.ahead > 0 && <section aria-label="Как забрать работу"><h4>Как забрать работу</h4>
      <div className="copy-out">
        {data?.remote ? <><p>На сервер {data.remote}. Перед отправкой «Поток» спросит вас во «Входящих».</p>
          {copy.pending ? <a href="#/inbox">Решить во «Входящих»</a> : <Button variant="tonal" disabled={busy}
            onClick={() => void act(() => api().repos.push(ref)).then(value => say(value, 'Запрос на отправку ждёт вашего решения во «Входящих».'))}><Upload size={20} />Отправить</Button>}</> :
          <p>На сервер отправить нельзя: у репозитория нет адреса по HTTPS или SSH.</p>}
      </div>
      {copy.fetch && <div className="copy-out"><p>В свою папку без сервера: выполните команду в своём терминале.<code className="copy-command" tabIndex={0}>{copy.fetch}</code></p>
        <Button variant="text" onClick={() => { if (copyText(copy.fetch!)) { setCopied(true); setTimeout(() => setCopied(false), 1500) } }}>
          {copied ? <Check size={20} /> : <Copy size={20} />}{copied ? 'Скопировано' : 'Скопировать'}</Button></div>}
    </section>}
    {asking && <Dialog title={'Удалить копию ' + copy.name + '?'} onClose={() => askRemoval(false)} actions={<>
      <Button variant="text" onClick={() => askRemoval(false)}>Отмена</Button>
      <Button variant="primary" onClick={() => { askRemoval(false); void act(() => api().repos.removeBranch(ref)).then(value => { if (!value) say(value, '') }) }}>Удалить</Button></>}>
      <p>Правки и коммиты этой копии, которые вы не забрали, пропадут. Ветка в вашей папке и на сервере останется.</p>
    </Dialog>}
  </div>
}
