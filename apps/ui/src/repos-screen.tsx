import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Button, Empty, Notice, TabPanel, Tabs } from '@flow/design-system'
import type { FolderRefusal, LocalFolder, LocalFolders, LocalNode, LocalRepository } from '@flow/shared'
import { BranchesTab, useBranches, WorkDialog } from './branches'
import { ArrowBack, ChevronRight, Folder, FolderOpen, GitBranch, RefreshCw, Trash2 } from './icons'
import { useOwnerGeneration } from './owner'
import { CodeTab } from './repo-code'
import { api, plural, stateLine, useKept, useView, type Info, type Repo, type RepoPlace, type WorkSeed } from './repo-data'
import { HistoryTab } from './repo-history'
import { OptionsTab } from './repo-options'
import { OverviewTab } from './repo-overview'
import { TerminalTab } from './repo-terminal'
import './chat.css'
import './repos.css'
import './repo.css'

// S7-10: «Репозитории». On the left the person's own folders as a tree; on the right what the chosen one holds.
// The core keeps the paths: the screen only names folders by their ids.

type Selection = { folder: string; node: string } | undefined
type Row = { id: string; folder: string; node?: LocalNode; level: number; label: string; branch: boolean; repository: boolean }
const refusals: Record<FolderRefusal, string> = {
  system: 'Системную папку или диск целиком добавить нельзя. Выберите папку с репозиториями.',
  flow: 'Это папка самого «Потока». Выберите свою папку с репозиториями.',
  duplicate: 'Эта папка уже в списке.',
  limit: 'В списке уже 20 папок. Уберите лишнюю, чтобы добавить новую.',
  unreadable: 'Папку не удалось прочитать.',
  branches: 'В папке есть ветки «Потока». Удалите их на вкладке «Ветки» или уберите папку вместе с ними.',
  different: 'Это другая папка. Укажите ту, что лежит по прежнему пути, или добавьте эту как новую.',
}
const repositoryTabs = [{ id: 'overview', label: 'Обзор' }, { id: 'code', label: 'Код' }, { id: 'branches', label: 'Ветки' }, { id: 'history', label: 'История' },
  { id: 'terminal', label: 'Терминал' }, { id: 'options', label: 'Параметры' }] as const

/** The rows of the tree in the order they show, with what is open. */
export function rows(folders: LocalFolder[], open: ReadonlySet<string>): Row[] {
  const result: Row[] = []
  for (const folder of folders) {
    const children = new Map<string | null, LocalNode[]>()
    for (const node of folder.nodes) children.set(node.parent, [...children.get(node.parent) ?? [], node])
    const root = children.get(null)?.[0]
    const rootId = folder.id + ':' + (root?.id ?? 'root')
    result.push({ id: rootId, folder: folder.id, node: root, level: 1, label: folder.name,
      branch: !!root && (children.get(root.id)?.length ?? 0) > 0, repository: root?.kind === 'repository' })
    if (!root || !open.has(rootId)) continue
    const walk = (parent: string, level: number) => {
      for (const node of [...children.get(parent) ?? []].sort((a, b) => a.name.localeCompare(b.name))) {
        const id = folder.id + ':' + node.id
        const branch = (children.get(node.id)?.length ?? 0) > 0
        result.push({ id, folder: folder.id, node, level, label: node.name, branch, repository: node.kind === 'repository' })
        if (branch && open.has(id)) walk(node.id, level + 1)
      }
    }
    walk(root.id, 2)
  }
  return result
}

/** What is chosen now, the first folder at the start. A folder that went missing, or whose chosen node did, is chosen as a whole: it can still be managed. */
export function chosen(folders: LocalFolder[], selected: Selection) {
  const folder = folders.find(item => item.id === selected?.folder) ?? folders[0]
  if (!folder) return undefined
  const node = folder.nodes.find(item => item.id === selected?.node) ?? folder.nodes.find(item => item.parent === null)
  return { row: folder.id + ':' + (node?.id ?? 'root'), folder, node }
}

export function RepositoriesScreen() {
  const generation = useOwnerGeneration()
  if (generation === undefined) return <Empty action={<a href="#/extensions/connections">Войти в Codex</a>}>Чтобы увидеть репозитории, войдите в Codex.</Empty>
  return <Repositories key={generation} generation={generation} />
}

function Repositories({ generation }: { generation: number }) {
  const [folders, setFolders] = useState<LocalFolders['folders']>()
  const [selected, setSelected] = useKept<Selection>('repos selected', undefined)
  const [open, setOpen] = useKept<ReadonlySet<string>>('repos open', new Set())
  // In a narrow window the list and what was chosen in it take turns.
  const [listed, list] = useKept('repos listed', true)
  const [notice, setNotice] = useState<string>()
  const [busy, setBusy] = useState(false)
  const tree = useRef<HTMLUListElement>(null)
  useEffect(() => {
    let live = true
    Promise.resolve().then(() => api().repos.folders({ generation })).then(value => {
      if (!live) return
      setFolders(value.folders)
      // The folders themselves start open; what the person closed or opened later stays so.
      setOpen(previous => previous.size ? previous : new Set(value.folders.flatMap(folder => folder.nodes.filter(node => node.parent === null).map(node => folder.id + ':' + node.id))))
    }, () => { if (live) setNotice('Не удалось прочитать список папок.') })
    return () => { live = false }
  }, [generation])
  const shown = useMemo(() => rows(folders ?? [], open), [folders, open])
  const current = chosen(folders ?? [], selected)

  // The pressed button was disabled or went away with its view: once the result shows, the keyboard goes on from the
  // chosen row.
  const acted = useRef(false)
  useEffect(() => {
    if (busy) { acted.current = true; return }
    if (!acted.current) return
    acted.current = false
    const frame = requestAnimationFrame(() => {
      if (document.activeElement === document.body) tree.current?.querySelector<HTMLElement>('[tabindex="0"]')?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [busy])

  async function act(work: () => Promise<void>) {
    setBusy(true)
    setNotice(undefined)
    try { await work() } catch { setNotice('Не получилось. Попробуйте ещё раз.') } finally { setBusy(false) }
  }
  const add = () => act(async () => {
    const result = await api().repos.addFolder({ generation })
    setFolders(result.folders)
    if (result.refused) setNotice(refusals[result.refused])
    const added = result.folders.find(folder => folder.id === result.added)
    const root = added?.nodes.find(node => node.parent === null)
    if (added && root) {
      setOpen(previous => new Set([...previous, added.id + ':' + root.id]))
      setSelected({ folder: added.id, node: root.id })
      list(false)
      if (!added.repositories) setNotice('В папке не нашлось репозиториев Git.')
    }
  })
  const scan = (folder: string) => act(async () => {
    const before = folders?.find(item => item.id === folder)
    const result = await api().repos.scanFolder({ generation, folder })
    setFolders(result.folders)
    const after = result.folders.find(item => item.id === folder)
    const root = after?.nodes.find(node => node.parent === null)
    if (after?.state === 'missing') setNotice('Папка «' + after.name + '» не найдена.')
    // A folder that came back opens as a newly added one does.
    else if (root && before?.state === 'missing') setOpen(previous => new Set([...previous, folder + ':' + root.id]))
  })
  // The core opens the window and takes only the folder at the same path; its branches and place in the list stay.
  const confirm = (folder: string) => act(async () => {
    const result = await api().repos.confirmFolder({ generation, folder })
    setFolders(result.folders)
    // The answer stands under the list: a narrow window goes back to it.
    if (result.refused || result.confirmed) list(true)
    if (result.refused) return setNotice(refusals[result.refused])
    const after = result.folders.find(item => item.id === folder)
    const root = after?.nodes.find(node => node.parent === null)
    if (root) setOpen(previous => new Set([...previous, folder + ':' + root.id]))
    if (result.confirmed) setNotice(confirmedNotice(after))
  })
  // A folder with Flow's branches stays until the person agrees to remove them with it.
  const [held, hold] = useState<string>()
  const remove = (folder: string, branches = false) => act(async () => {
    if (!branches) hold(undefined)
    const result = await api().repos.removeFolder({ generation, folder, ...(branches && { branches: true as const }) })
    setFolders(result.folders)
    if (result.refused) {
      const missing = result.folders.find(item => item.id === folder)?.state === 'missing'
      setNotice(result.refused === 'branches' && missing ? 'В папке есть ветки «Потока». Их неотправленные коммиты пропадут, если убрать папку вместе с ними.' : refusals[result.refused])
      if (result.refused === 'branches') hold(folder)
      return
    }
    hold(undefined)
  })
  function choose(row: Row) {
    hold(undefined)
    setSelected({ folder: row.folder, node: row.node?.id ?? '' })
  }
  function toggle(id: string, value?: boolean) {
    setOpen(previous => {
      const next = new Set(previous)
      if (value ?? !next.has(id)) next.add(id); else next.delete(id)
      return next
    })
  }
  function keys(event: KeyboardEvent) {
    const index = shown.findIndex(item => item.id === current?.row)
    const row = shown[index]
    const focus = (next: Row | undefined) => {
      if (!next) return
      choose(next)
      requestAnimationFrame(() => tree.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(next.id)}"]`)?.focus())
    }
    if (event.key === 'ArrowDown') focus(shown[index + 1])
    else if (event.key === 'ArrowUp') focus(shown[index - 1])
    else if (event.key === 'Home') focus(shown[0])
    else if (event.key === 'End') focus(shown.at(-1))
    else if (event.key === 'Enter' && row) list(false)
    else if (event.key === 'ArrowRight' && row?.branch) {
      if (!open.has(row.id)) toggle(row.id, true); else focus(shown[index + 1])
    } else if (event.key === 'ArrowLeft' && row) {
      if (row.branch && open.has(row.id)) toggle(row.id, false)
      else if (row.node?.parent) focus(shown.find(item => item.id === row.folder + ':' + row.node!.parent))
    } else return
    event.preventDefault()
  }

  const message = notice && <p className="repos-notice" role="status">{notice}</p>
  if (!folders) return message || <p className="repos-quiet">Читаем папки…</p>
  if (!current) return <>
    <Empty action={<Button variant="primary" disabled={busy} onClick={add}><FolderOpen size={20} />Добавить папку</Button>}>Добавьте папку, где лежат ваши репозитории.</Empty>
    {message}
  </>
  const { folder, node } = current
  const care = { busy, scan: () => scan(folder.id), confirm: () => void confirm(folder.id), remove: () => void remove(folder.id), held: held === folder.id, release: () => hold(undefined), removeAll: () => void remove(folder.id, true) }
  const back = <Button variant="icon" className="repos-back" aria-label="К списку репозиториев" title="К списку репозиториев" onClick={() => list(true)}><ArrowBack size={20} /></Button>
  return <div className="repos-layout" data-listed={listed}>
    <nav className="repos-tree" aria-label="Репозитории и папки">
      <header>
        <h2>Папки</h2>
        <Button variant="icon" aria-label="Добавить папку" title="Добавить папку" disabled={busy} onClick={add}><FolderOpen size={20} /></Button>
      </header>
      <ul role="tree" aria-label="Репозитории и папки" ref={tree} onKeyDown={keys}>
        {shown.map(row => <li key={row.id} role="treeitem" aria-level={row.level} aria-selected={row.id === current.row}
          aria-expanded={row.branch ? open.has(row.id) : undefined} tabIndex={row.id === current.row ? 0 : -1} data-row={row.id}
          data-kind={row.repository ? 'repository' : 'folder'} onClick={() => { choose(row); list(false) }}>
          <span className="repos-row" style={{ paddingInlineStart: (row.level - 1) * 12 }}>
            <span className="repos-toggle" onClick={event => { if (row.branch) { event.stopPropagation(); toggle(row.id) } }}>
              {row.branch && <ChevronRight size={20} />}
            </span>
            {row.repository ? <GitBranch size={20} /> : <Folder size={20} />}
            <span>{row.label}</span>
          </span>
        </li>)}
      </ul>
      {message}
    </nav>
    <section className="repos-detail" aria-label="Сведения">
      {!node ? <MissingFolder folder={folder} care={care} back={back} /> :
        node.kind === 'repository' ? <RepositoryView key={folder.id + node.id} generation={generation} folder={folder} node={node} care={care} back={back} /> :
          <FolderView folder={folder} node={node} care={care} back={back} choose={id => {
            // The way to it opens in the tree as well.
            const above: string[] = []
            for (let at = folder.nodes.find(item => item.id === id)?.parent; at; at = folder.nodes.find(item => item.id === at)?.parent) above.push(folder.id + ':' + at)
            setOpen(previous => new Set([...previous, ...above]))
            setSelected({ folder: folder.id, node: id })
          }} />}
    </section>
  </div>
}

/** What the person may do with a folder they added, whatever stands in its place now. */
interface FolderActionsProps { busy: boolean; scan: () => Promise<void>; remove: () => void; held: boolean; removeAll: () => void }
interface FolderCare extends FolderActionsProps { confirm: () => void; release: () => void }
function FolderActions({ busy, scan, remove, held, removeAll }: Readonly<FolderActionsProps>) {
  return <>
    <div className="repos-actions">
      <Button variant="tonal" disabled={busy} onClick={() => void scan()}><RefreshCw size={20} />Обновить</Button>
      <Button variant="text" disabled={busy} onClick={remove}><Trash2 size={20} />Убрать из списка</Button>
    </div>
    <p className="repos-quiet">Файлы на диске остаются на месте: «Поток» только убирает папку из списка.</p>
    {held && <Notice kind="error" action={<Button variant="primary" disabled={busy} onClick={removeAll}>Убрать вместе с ветками</Button>}>
      В репозиториях этой папки есть ветки «Потока». Их копии и коммиты, которые вы не забрали, пропадут вместе с папкой.</Notice>}
  </>
}

/** What the person learns once the folder is theirs again. */
export function confirmedNotice(folder: LocalFolder | undefined) {
  return (folder?.state === 'ready' ? 'Папка снова узнана, ветки «Потока» на месте.' : 'Папка подтверждена, но пока не отвечает. Нажмите «Обновить» позже.') +
    ' Codex больше не видит код её репозиториев: здесь может лежать уже другой. Откройте доступ в «Параметрах» там, где он нужен.'
}

export function MissingFolder({ folder, care, back }: { folder: LocalFolder; care: FolderCare; back?: ReactNode }) {
  return <div className="repos-view">
    <header>{back}<h2>{folder.name}</h2></header>
    <p className="repos-place"><code>{folder.place}</code></p>
    <Notice kind="warning" action={<Button variant="primary" disabled={care.busy} onClick={care.confirm}><FolderOpen size={20} />Указать папку заново</Button>}>
      Папка не найдена: её нет на месте, диск не отвечает или на её месте другая папка.</Notice>
    <p>Вернули папку — нажмите «Обновить». Если она на месте, а «Поток» её не узнаёт, например после переподключения диска, укажите её заново: ветки «Потока» и их неотправленные коммиты сохранятся.</p>
    <p className="repos-quiet">Подойдёт только папка по этому же пути. Доступ Codex к коду её репозиториев закроется, пока вы не откроете его снова.</p>
    <FolderActions {...care} />
  </div>
}

function FolderView({ folder, node, care, back, choose }: { folder: LocalFolder; node: LocalNode; care: FolderCare; back: ReactNode; choose: (node: string) => void }) {
  const root = node.parent === null
  const below = useMemo(() => {
    const places = new Map([[node.id, '']])
    const found: { node: LocalNode; place: string }[] = []
    // A node comes after the one it lies in.
    for (const item of folder.nodes) {
      const parent = item.parent === null ? undefined : places.get(item.parent)
      if (parent === undefined) continue
      places.set(item.id, parent + item.name + '/')
      if (item.kind === 'repository') found.push({ node: item, place: parent.slice(0, -1) })
    }
    return found.sort((a, b) => a.node.name.localeCompare(b.node.name))
  }, [folder, node])
  return <div className="repos-view">
    <header>{back}<h2>{node.name}</h2></header>
    {root && <p className="repos-place"><code>{folder.place}</code></p>}
    <p>{below.length ? plural(below.length, 'репозиторий', 'репозитория', 'репозиториев') + ' внутри.' : 'Репозиториев Git внутри нет.'}</p>
    {below.length > 0 && <ul className="repos-below" aria-label="Репозитории внутри">{below.map(item => <li key={item.node.id}>
      <button type="button" onClick={() => choose(item.node.id)}><GitBranch size={20} /><span>{item.node.name}</span>{item.place && <small>{item.place}</small>}</button></li>)}</ul>}
    {root && <Skipped folder={folder} />}
    {root && <FolderActions {...care} />}
  </div>
}

function Skipped({ folder }: { folder: LocalFolder }) {
  const { links, modules, devices } = folder.skipped
  return <>
    {folder.truncated && <p className="repos-quiet">Папка большая: показана только её часть.</p>}
    {(links > 0 || modules > 0 || devices > 0) && <p className="repos-quiet">
      Не просмотрены: {[links && plural(links, 'ссылка', 'ссылки', 'ссылок'),
        modules && plural(modules, 'папка node_modules', 'папки node_modules', 'папок node_modules'),
        devices && plural(devices, 'папка на другом диске', 'папки на другом диске', 'папок на другом диске')]
        .filter(Boolean).join(', ')}.
    </p>}
  </>
}

type ViewProps = { generation: number; folder: LocalFolder; node: LocalNode; care: FolderCare; back: ReactNode }
/** Whoever walks the tree with the arrow keys passes many repositories: git starts on the one they stay at. */
function RepositoryView(props: ViewProps) {
  const [settled, settle] = useState(false)
  useEffect(() => { const timer = setTimeout(() => settle(true), 150); return () => clearTimeout(timer) }, [])
  return settled ? <Workplace {...props} /> : <div className="repos-view"><header>{props.back}<h2>{props.node.name}</h2></header></div>
}

const unavailable: Record<Extract<LocalRepository, { state: 'unavailable' }>['reason'], string> = {
  missing: 'Репозитория нет на месте. Обновите папку.',
  git: 'Git не смог прочитать этот репозиторий. Если инструменты разработчика macOS не установлены, установите их командой xcode-select --install.',
  foreign: 'Данные Git этого репозитория лежат вне выбранной папки, поэтому «Поток» их не читает.',
}
function Workplace({ generation, folder, node, care, back }: ViewProps) {
  const [info, setInfo] = useState<LocalRepository>()
  const [failed, setFailed] = useState(false)
  const [serial, renew] = useState(0)
  const [at, setAt] = useKept<RepoPlace>('place ' + folder.id + node.id, { tab: 'overview', code: { source: { kind: 'disk' } }, history: {} })
  const [work, setWork] = useState<WorkSeed>()
  const ref = useMemo(() => ({ generation, folder: folder.id, node: node.id }), [generation, folder.id, node.id])
  const branches = useBranches(ref)
  const ready = info?.state === 'ready' ? info : undefined
  const refs = useView(ready && 'refs', () => api().repos.refs(ref), serial)
  useEffect(() => {
    let live = true
    Promise.resolve().then(() => api().repos.local(ref)).then(value => {
      if (!live) return
      setInfo(value)
      setFailed(false)
    }, () => { if (live) setFailed(true) })
    return () => { live = false }
  }, [ref, serial])
  const reload = branches.reload
  const refresh = () => { renew(value => value + 1); reload() }
  // Back in the window after work in another program: what is open is read again, also a file whose state in git is the same.
  useEffect(() => {
    let last = Date.now()
    const back = () => { if (Date.now() - last > 5000) { last = Date.now(); refresh() } }
    window.addEventListener('focus', back)
    return () => window.removeEventListener('focus', back)
  }, [])
  const go = useCallback((place: Partial<RepoPlace>) => {
    // The folder may be asked about on another tab: the question is put anew after it.
    if (place.tab) care.release()
    setAt(previous => ({ ...previous, ...place }))
  }, [])
  // The folder the person added is this repository itself: it is managed here, there is no other row for it.
  const own = node.parent === null && <section className="repo-folder" aria-label="Папка в списке">
    <h3>Папка в списке</h3>
    <Skipped folder={folder} />
    <FolderActions {...care} scan={async () => { await care.scan(); refresh() }} />
  </section>
  if (!ready) return <div className="repos-view">
    <header>{back}<h2>{node.name}</h2></header>
    {failed || info ? <Notice kind="warning" action={<Button variant="text" onClick={refresh}>Повторить</Button>}>
      {info?.state === 'unavailable' ? unavailable[info.reason] : 'Не удалось прочитать репозиторий.'}</Notice> : <p className="repos-quiet" role="status">Читаем репозиторий…</p>}
    {(failed || info) && own}
  </div>
  const repo: Repo = { generation, folder, node, ref, info: ready, branches, refs, serial, at, go, work: seed => setWork(seed ?? {}) }
  return <div className="repos-view repo-view" data-tab={at.tab}>
    <header>{back}
      <div><h2>{node.name}</h2><p title={upstreamWords(ready)}>{stateLine(ready)}</p></div>
      <Button variant="icon" aria-label="Обновить сведения" title="Обновить сведения" onClick={refresh}><RefreshCw size={20} /></Button>
      {ready.head && <Button variant="primary" onClick={() => setWork({})}>Работать в ветке</Button>}
    </header>
    <Tabs label="Разделы репозитория" items={repositoryTabs} selected={at.tab} panel="repo" onSelect={tab => go({ tab })} />
    <TabPanel id="repo" tab={at.tab} className="repo-panel">
      {at.tab === 'overview' ? <OverviewTab repo={repo} /> : at.tab === 'code' ? <CodeTab repo={repo} /> : at.tab === 'branches' ? <BranchesTab repo={repo} /> :
        at.tab === 'history' ? <HistoryTab repo={repo} /> : at.tab === 'terminal' ? <TerminalTab repo={repo} /> : <OptionsTab repo={repo}>{own}</OptionsTab>}
    </TabPanel>
    {work && <WorkDialog repo={repo} seed={work} onClose={() => setWork(undefined)} />}
  </div>
}
const upstreamWords = ({ upstream }: Info) => upstream && !upstream.gone ? `Против ${upstream.name}, на момент вашего последнего git fetch` : undefined
