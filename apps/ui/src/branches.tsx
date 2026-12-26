import { useEffect, useRef, useState } from 'react'
import { Button, Chip, Field, Option, SearchSelect, Select } from '@flow/design-system'
import type { BranchEntry, BranchFile, BranchRefusal, LocalAuthor, LocalBranch, LocalBranchesResult, LocalFolder, LocalNode } from '@flow/shared'
import { CodeEditor } from './code-editor'
import { ArrowBack, Commit, File, Folder, MessageSquare, Save, Trash2, Upload } from './icons'
import './code-editor.css'

// S7-11: Flow's branches of the person's own repository. Each lives in Flow's own clone with its working copy; the
// person's folder is only read. A commit stays in the clone, a push waits in «Входящие».

function api() {
  const flow = window.flow
  if (!flow) throw new Error('No bridge')
  return flow
}
type Place = { generation: number; folder: LocalFolder; node: LocalNode }
const refusals: Record<BranchRefusal, string> = {
  exists: 'Ветка с таким именем уже есть.',
  base: 'Такой ветки-основы в репозитории нет. Обновите сведения.',
  limit: 'У репозитория уже 50 веток «Потока». Удалите лишние.',
  git: 'Git не смог выполнить действие. Обновите сведения и попробуйте ещё раз.',
  nothing: 'Отправлять нечего: в ветке нет новых коммитов.',
  remote: 'У репозитория нет удалённого адреса, куда «Поток» может отправить ветку.',
  pending: 'Запрос на отправку этой ветки уже ждёт решения во «Входящих».',
  missing: 'Репозитория или рабочей копии ветки нет на месте. Обновите сведения.',
  name: 'Git не примет такое имя. Уберите пробелы, «..» и знаки ~ ^ : ? * [ \\.',
  overlap: 'Такое имя мешает другой ветке: в Git нельзя держать рядом «fix» и «fix/refund». Выберите другое.',
  changes: 'В рабочей копии есть изменения без коммита. Сначала сделайте коммит.',
  conflict: 'Основа изменила те же строки, что и ветка. Ветка осталась как была: сведите изменения в терминале.',
  author: 'Укажите имя и почту автора: ими подписывается слияние.',
  partial: 'В вашей папке репозиторий скачан не целиком. Скачайте недостающее в своём Git и попробуйте ещё раз.',
  time: 'Git не успел закончить. Попробуйте ещё раз.',
  secret: 'Похоже, в команде есть токен или пароль. «Поток» такое не сохраняет: возьмите значение из переменной окружения.',
}

/** The branches of the repository, read from the core; every change returns the new list. */
export function useBranches({ generation, folder, node }: Place) {
  const [data, set] = useState<LocalBranchesResult>()
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [serial, reload] = useState(0)
  const ref = { generation, folder: folder.id, node: node.id }
  useEffect(() => {
    let live = true
    const read = () => api().repos.branches({ generation, folder: folder.id, node: node.id })
      .then(value => { if (live) { set(value); setFailed(false) } }, () => { if (live) setFailed(true) })
    void read()
    const stop = window.flow?.on('inbox.pushes', () => void read())
    return () => { live = false; stop?.() }
  }, [generation, folder.id, node.id, serial])
  async function act(work: () => Promise<LocalBranchesResult>) {
    setBusy(true)
    try {
      const value = await work()
      set(value)
      setFailed(false)
      return value
    } catch { setFailed(true) } finally { setBusy(false) }
  }
  return { data, failed, busy, act, ref, reload: () => reload(value => value + 1) }
}
type Branches = ReturnType<typeof useBranches>

export function BranchesTab({ place, branches }: { place: Place; branches: Branches }) {
  const { data, failed, busy, act, ref, reload } = branches
  // Files may have changed in the copy since: the tab reads the branches again when it opens.
  useEffect(() => { reload() }, [])
  const [name, setName] = useState('')
  const [base, setBase] = useState<string>()
  const [notice, setNotice] = useState<string>()
  const [open, setOpen] = useState<string>()
  if (failed && !data) return <p>Не удалось прочитать ветки.</p>
  if (!data) return <p className="repos-quiet">Читаем ветки…</p>
  const chosen = base ?? (data.bases.includes('main') ? 'main' : data.bases[0])
  const say = (value: LocalBranchesResult | undefined, done: string) =>
    setNotice(!value ? 'Не получилось. Попробуйте ещё раз.' : value.refused ? refusals[value.refused] : done)
  async function create() {
    if (!chosen || !name.trim()) return
    const value = await act(() => api().repos.createBranch({ ...ref, name: name.trim(), base: chosen }))
    say(value, 'Ветка создана. Её файлы — на вкладке «Файлы».')
    if (value?.created) { setName(''); setOpen(value.created) }
  }
  return <div className="branches">
    <form className="branch-create" onSubmit={event => { event.preventDefault(); void create() }}>
      <label className="branch-field"><span>Новая ветка</span>
        <Field value={name} maxLength={255} placeholder="fix/refund" spellCheck={false} onChange={event => setName(event.target.value)} />
      </label>
      <label className="branch-field"><span id="branch-base">Основа</span>
        <SearchSelect aria-labelledby="branch-base" className="flow-field" value={chosen} search="Найти ветку" empty="Такой ветки нет"
          options={data.bases.map(item => ({ value: item, label: item }))} onChange={setBase} disabled={!data.bases.length} />
      </label>
      <Button type="submit" variant="tonal" disabled={busy || !name.trim() || !chosen}>Создать ветку</Button>
    </form>
    <p className="repos-quiet">Ветка живёт в копии репозитория внутри «Потока». Ваша папка и её Git остаются как есть.</p>
    {notice && <p role="status">{notice}</p>}
    {data.branches.length ? <ul className="branch-list">{data.branches.map(branch =>
      <BranchRow key={branch.id} branch={branch} place={place} data={data} busy={busy} open={open === branch.id}
        toggle={() => setOpen(open === branch.id ? undefined : branch.id)} act={act} say={say} />)}</ul> :
      <p className="repos-quiet">Веток «Потока» у этого репозитория пока нет.</p>}
  </div>
}

function BranchRow({ branch, place, data, busy, open, toggle, act, say }: {
  branch: LocalBranch; place: Place; data: LocalBranchesResult; busy: boolean; open: boolean; toggle: () => void
  act: Branches['act']; say: (value: LocalBranchesResult | undefined, done: string) => void
}) {
  const ref = { generation: place.generation, folder: place.folder.id, node: place.node.id, branch: branch.id }
  const [message, setMessage] = useState('')
  const [author, setAuthor] = useState<LocalAuthor>(data.author ?? { name: '', email: '' })
  const confirm = useRef<HTMLDialogElement>(null)
  const ready = branch.state === 'ready'
  async function commit() {
    const value = await act(() => api().repos.commit({ ...ref, message: message.trim(), author: { name: author.name.trim(), email: author.email.trim() } }))
    say(value, 'Коммит сделан в ветке ' + branch.name + '.')
    if (value?.committed) setMessage('')
  }
  async function start() {
    try {
      const state = await api().chat.state('main')
      await api().chat.route({ threadId: 'main', generation: state.generation,
        route: { kind: 'branch', branch: branch.id, name: branch.name, repository: place.node.name } })
      location.hash = '#/overview'
    } catch { say(undefined, '') }
  }
  return <li className="branch-row">
    <header>
      <span className="branch-name"><code>{branch.name}</code><small>от {branch.base}</small></span>
      {!ready && <Chip>Нет рабочей копии</Chip>}
      {branch.pending && <Chip>Ждёт отправки</Chip>}
      <Button variant="text" aria-expanded={open} onClick={toggle}>{open ? 'Свернуть' : 'Действия'}</Button>
    </header>
    <p className="repos-quiet">{[branch.ahead ? 'Коммитов: ' + branch.ahead : 'Новых коммитов нет',
      branch.changes === null ? 'Git не смог перечислить изменения' : branch.changes ? 'Несохранённых в коммит изменений: ' + branch.changes : 'Рабочая копия совпадает с коммитом',
      branch.pushed && 'Отправлена ' + new Date(branch.pushed.at).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })].filter(Boolean).join(' · ')}</p>
    {open && <div className="branch-actions">
      <div className="repos-actions">
        <Button variant="tonal" disabled={busy || !ready || data.perimeter} onClick={() => void start()}><MessageSquare size={20} />Начать сессию</Button>
        <Button variant="tonal" disabled={busy || !ready || branch.pending || !branch.ahead || !data.remote}
          onClick={() => void act(() => api().repos.push(ref)).then(value => say(value, 'Запрос на отправку ждёт вашего решения во «Входящих».'))}>
          <Upload size={20} />Отправить</Button>
        <Button variant="text" disabled={busy} onClick={() => confirm.current?.showModal()}><Trash2 size={20} />Удалить</Button>
      </div>
      {data.perimeter && <p className="repos-quiet">Сессия в ветке передаёт её код в Codex. Для этого снимите флажок «Код не покидает периметр» в «Параметрах».</p>}
      {!data.remote && <p className="repos-quiet">Отправка недоступна: у репозитория нет удалённого адреса по HTTPS или SSH.</p>}
      {ready && branch.changes !== 0 && <form className="branch-commit" onSubmit={event => { event.preventDefault(); void commit() }}>
        <label className="branch-field"><span>Сообщение коммита</span>
          <textarea className="flow-field" rows={3} maxLength={2000} value={message} onChange={event => setMessage(event.target.value)} />
        </label>
        <div className="branch-author">
          <label className="branch-field"><span>Автор</span>
            <Field value={author.name} maxLength={200} onChange={event => setAuthor({ ...author, name: event.target.value })} /></label>
          <label className="branch-field"><span>Почта</span>
            <Field type="email" value={author.email} maxLength={254} onChange={event => setAuthor({ ...author, email: event.target.value })} /></label>
        </div>
        <Button type="submit" variant="primary" disabled={busy || !message.trim() || !author.name.trim() || !author.email.trim()}><Commit size={20} />Сделать коммит</Button>
      </form>}
    </div>}
    <dialog ref={confirm} aria-label="Удалить ветку">
      <h3>Удалить ветку {branch.name}?</h3>
      <p>Рабочая копия и коммиты этой ветки в «Потоке» пропадут. Отправленная ветка на сервере останется.</p>
      <footer>
        <Button variant="text" onClick={() => confirm.current?.close()}>Отмена</Button>
        <Button variant="primary" onClick={() => {
          confirm.current?.close()
          void act(() => api().repos.removeBranch(ref)).then(value => say(value, 'Ветка удалена.'))
        }}>Удалить</Button>
      </footer>
    </dialog>
  </li>
}

export function OptionsTab({ branches, where }: { branches: Branches; where: string }) {
  const { data, busy, act, ref } = branches
  return <div className="repos-facts">
    <label className="branch-perimeter">
      <input type="checkbox" checked={data?.perimeter ?? true} disabled={!data || busy}
        onChange={event => void act(() => api().repos.perimeter({ ...ref, perimeter: event.target.checked }))} />
      <span>Код не покидает периметр</span>
    </label>
    <p>{data?.perimeter ?? true
      ? 'Код этого репозитория не передаётся в Codex: «Поток» показывает сведения о нём, а в ветках вы работаете сами.'
      : 'В сессии чата в ветке Codex читает и меняет файлы её рабочей копии и запускает команды без сети. Коммит и отправка остаются за вами.'}</p>
    <dl>
      <dt>Путь</dt><dd><code>{where}</code></dd>
      <dt>Удалённый адрес</dt><dd>{data?.remote ? <code>{data.remote}</code> : 'Не задан'}</dd>
    </dl>
  </div>
}

type Opened = { path: string; file: BranchFile; draft: string; serial: number; conflict?: Extract<BranchFile, { kind: 'text' }> }
const unsaved = (opened: Opened) => !!opened.conflict || (opened.file.kind === 'text' ? opened.draft !== opened.file.text : opened.file.kind === 'missing')
/** Text the person has not saved yet, by repository, branch and file: it stays when they open another file or tab. */
const drafts = new Map<string, Opened>()
// Files whose save has not answered yet: their draft is kept until it does.
const saving = new Set<string>()

export function FilesTab({ place, branches }: { place: Place; branches: Branches }) {
  const list = branches.data?.branches.filter(branch => branch.state === 'ready') ?? []
  const [chosen, choose] = useState<string>()
  const branch = list.find(item => item.id === chosen) ?? list[0]
  if (!branches.data) return <p className="repos-quiet">Читаем ветки…</p>
  if (!branch) return <p className="repos-quiet">Файлы открываются в ветке «Потока». Создайте ветку на вкладке «Ветки».</p>
  return <div className="branch-files">
    <label className="branch-field"><span id="files-branch">Ветка</span>
      <Select aria-labelledby="files-branch" className="flow-field" value={branch.id} onChange={choose}>
        {list.map(item => <Option key={item.id} value={item.id}>{item.name}</Option>)}
      </Select>
    </label>
    <Files key={branch.id} place={place} branch={branch.id} />
  </div>
}

function Files({ place, branch }: { place: Place; branch: string }) {
  const ref = { generation: place.generation, folder: place.folder.id, node: place.node.id, branch }
  const [dir, setDir] = useState('')
  const [entries, setEntries] = useState<{ dir: string; items: BranchEntry[]; truncated: boolean }>()
  const [opened, setOpened] = useState<Opened>()
  const [notice, setNotice] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [fresh, setFresh] = useState('')
  const [listing, relist] = useState(0)
  const serial = useRef(0)
  // The file open now, for answers that come after the person moved on.
  const live = useRef<Opened>(undefined)
  useEffect(() => { live.current = opened })
  // Gone from the screen: a late answer goes to the kept draft.
  useEffect(() => () => { live.current = undefined }, [])
  const { generation, folder, node } = place
  const keyOf = (path: string) => [folder.id, node.id, branch, path].join('\0')
  useEffect(() => {
    if (!opened) return
    if (unsaved(opened) || saving.has(keyOf(opened.path))) drafts.set(keyOf(opened.path), opened)
    else drafts.delete(keyOf(opened.path))
  })
  useEffect(() => {
    let live = true
    api().repos.tree({ generation, folder: folder.id, node: node.id, branch, dir })
      .then(value => { if (live) setEntries({ dir, items: value.entries, truncated: value.truncated }) }, () => { if (live) setNotice('Не удалось прочитать папку.') })
    return () => { live = false }
  }, [generation, folder.id, node.id, branch, dir, listing])
  const join = (name: string) => dir ? dir + '/' + name : name
  async function open(path: string) {
    setNotice(undefined)
    const kept = drafts.get(keyOf(path))
    if (kept) {
      // Saving it later still checks the version the person opened: a change on disk meanwhile is not lost either.
      setOpened({ ...kept, serial: ++serial.current })
      return setNotice('Несохранённый текст этого файла на месте.')
    }
    try {
      const file = await api().repos.read({ ...ref, path })
      setOpened({ path, file, draft: file.kind === 'text' ? file.text : '', serial: ++serial.current })
    } catch { setNotice('Не удалось открыть файл.') }
  }
  async function save(force = false) {
    if (!opened || (opened.file.kind !== 'text' && opened.file.kind !== 'missing')) return
    setBusy(true)
    setNotice(undefined)
    const version = force && opened.conflict ? opened.conflict.version : opened.file.kind === 'text' ? opened.file.version : null
    // What went to disk: the person may go on typing while it is saved.
    const { path, draft: text, file: before } = opened
    const same = (current: Opened | undefined) => !!current && current.path === path
    // The answer may come when another file is open: then the kept draft of this one learns it.
    const apply = (change: (value: Opened) => Opened) => {
      setOpened(current => same(current) ? change(current!) : current)
      const kept = drafts.get(keyOf(path))
      if (kept && !same(live.current)) { const next = change(kept); if (unsaved(next)) drafts.set(keyOf(path), next); else drafts.delete(keyOf(path)) }
    }
    const tell = (text: string) => setNotice(same(live.current) ? text : `${path}: ${text}`)
    saving.add(keyOf(path))
    try {
      const result = await api().repos.write({ ...ref, path, text, version })
      if (result.saved) {
        apply(value => ({ ...value, file: { kind: 'text', text, version: result.version }, conflict: undefined }))
        tell('Сохранено в рабочей копии ветки.')
        if (before.kind === 'missing') relist(value => value + 1)
      } else if (result.current.kind === 'text') {
        // The person's text stays in the editor; the one on disk is shown next to it.
        const current = result.current
        apply(value => ({ ...value, conflict: current }))
      } else if (result.current.kind === 'missing') {
        // The file is gone from disk: the next save makes it again with the person's text.
        apply(value => ({ ...value, file: { kind: 'missing' }, conflict: undefined }))
        tell('Файла больше нет на диске. Ваш текст остался в редакторе: «Сохранить» создаст файл заново.')
      } else tell('На месте файла теперь двоичный или слишком большой файл. Ваш текст остался в редакторе: скопируйте его.')
    } catch { tell('Не удалось сохранить. Ваш текст остался в редакторе.') } finally { saving.delete(keyOf(path)); setBusy(false) }
  }
  function takeDisk() {
    if (!opened?.conflict) return
    setOpened({ path: opened.path, file: opened.conflict, draft: opened.conflict.text, serial: ++serial.current })
  }
  async function create() {
    const name = fresh.trim()
    if (!name || name.includes('/')) return
    setFresh('')
    const path = join(name)
    const kept = drafts.get(keyOf(path))
    setOpened(kept ? { ...kept, serial: ++serial.current } : { path, file: { kind: 'missing' }, draft: '', serial: ++serial.current })
  }
  const changed = !!opened && (opened.file.kind === 'text' ? opened.draft !== opened.file.text : opened.file.kind === 'missing')
  return <div className="branch-browser">
    <nav className="branch-tree" aria-label="Файлы ветки">
      <p className="branch-path"><code>/{dir}</code></p>
      <ul>
        {dir && <li><button type="button" onClick={() => setDir(dir.split('/').slice(0, -1).join('/'))}><ArrowBack size={18} />Наверх</button></li>}
        {entries?.dir === dir && entries.items.map(entry => <li key={entry.name}>
          <button type="button" aria-current={opened?.path === join(entry.name) ? 'true' : undefined}
            onClick={() => entry.kind === 'folder' ? setDir(join(entry.name)) : void open(join(entry.name))}>
            {entry.kind === 'folder' ? <Folder size={18} /> : <File size={18} />}<span>{entry.name}</span>
          </button>
        </li>)}
      </ul>
      {entries?.truncated && <p className="repos-quiet">Показаны первые 2000 файлов.</p>}
      <form className="branch-new" onSubmit={event => { event.preventDefault(); void create() }}>
        <Field aria-label="Новый файл" placeholder="Новый файл" value={fresh} maxLength={255} spellCheck={false} onChange={event => setFresh(event.target.value)} />
        <Button type="submit" variant="text" disabled={!fresh.trim() || fresh.includes('/')}>Создать</Button>
      </form>
    </nav>
    <section className="branch-editor" aria-label="Файл">
      {notice && <p role="status">{notice}</p>}
      {!opened ? <p className="repos-quiet">Выберите файл слева.</p> : <>
        <header><code>{opened.path}</code>{changed && <Chip>Не сохранено</Chip>}
          {(opened.file.kind === 'text' || opened.file.kind === 'missing') &&
            <Button variant="tonal" disabled={busy || !changed || !!opened.conflict} onClick={() => void save()}><Save size={20} />Сохранить</Button>}
        </header>
        {opened.file.kind === 'binary' ? <p>Двоичный файл: его содержимое здесь не показывается.</p> :
          opened.file.kind === 'large' ? <p>Файл больше 1 МБ: откройте его в своём редакторе.</p> : <>
            {opened.conflict && <div className="branch-conflict" role="alert">
              <p>Файл изменился на диске, пока вы его правили. Ваш текст остался в редакторе, версия с диска — ниже.</p>
              <div className="repos-actions">
                <Button variant="primary" disabled={busy} onClick={() => void save(true)}>Сохранить мою поверх</Button>
                <Button variant="text" disabled={busy} onClick={takeDisk}>Взять с диска</Button>
              </div>
            </div>}
            <CodeEditor key={opened.serial} text={opened.draft} path={opened.path} label={'Текст файла ' + opened.path}
              onChange={draft => setOpened(current => current && { ...current, draft })} />
            {opened.conflict && <details className="branch-disk" open>
              <summary>Версия на диске</summary>
              <CodeEditor key={'disk-' + opened.conflict.version} text={opened.conflict.text} path={opened.path} label={'Версия на диске ' + opened.path} readOnly />
            </details>}
          </>}
      </>}
    </section>
  </div>
}
