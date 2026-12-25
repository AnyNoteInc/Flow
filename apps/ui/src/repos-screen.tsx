import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Button, Chip } from '@flow/design-system'
import type { FolderRefusal, LocalFolder, LocalFolders, LocalNode, LocalRepository } from '@flow/shared'
import { BranchesTab, FilesTab, OptionsTab, useBranches } from './branches'
import { statusNames } from './chat-panel'
import { ChevronRight, Folder, FolderOpen, GitBranch, RefreshCw, Trash2 } from './icons'
import { useOwnerGeneration } from './owner'
import './chat.css'
import './repos.css'

/** The core's bridge; a call without it fails like a refused one. */
function api() {
  const flow = window.flow
  if (!flow) throw new Error('No bridge')
  return flow
}

// S7-10: «Репозитории». On the left the repositories Flow works in and the person's own folders as a tree; on the
// right what the chosen one holds. The core keeps the paths: the screen only names folders by their ids.

type Selection = { kind: 'registry' } | { kind: 'node'; folder: string; node: string }
type Row = { id: string; folder: string; node?: LocalNode; level: number; label: string; branch: boolean; repository: boolean }
const refusals: Record<FolderRefusal, string> = {
  system: 'Системную папку или диск целиком добавить нельзя. Выберите папку с репозиториями.',
  flow: 'Это папка самого «Потока». Выберите свою папку с репозиториями.',
  duplicate: 'Эта папка уже в списке.',
  limit: 'В списке уже 20 папок. Уберите лишнюю, чтобы добавить новую.',
  unreadable: 'Папку не удалось прочитать.',
  branches: 'В папке есть ветки «Потока». Удалите их на вкладке «Ветки» или уберите папку вместе с ними.',
}
const repositoryTabs = [['overview', 'Обзор'], ['branches', 'Ветки'], ['files', 'Файлы'], ['options', 'Параметры']] as const
type RepositoryTab = typeof repositoryTabs[number][0]
const plural = (count: number, one: string, few: string, many: string) => {
  const tail = count % 100, last = count % 10
  return count + ' ' + (tail > 10 && tail < 20 ? many : last === 1 ? one : last >= 2 && last <= 4 ? few : many)
}

/** The rows of the tree in the order they show, with what is open. */
export function rows(folders: LocalFolder[], open: Set<string>): Row[] {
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

export function RepositoriesScreen({ registry }: { registry: ReactNode }) {
  const generation = useOwnerGeneration()
  if (generation === undefined) return <p className="repos-signin">Чтобы увидеть репозитории, войдите в Codex.</p>
  return <Repositories key={generation} generation={generation} registry={registry} />
}

function Repositories({ generation, registry }: { generation: number; registry: ReactNode }) {
  const [folders, setFolders] = useState<LocalFolders['folders']>()
  const [selected, setSelected] = useState<Selection>({ kind: 'registry' })
  const [open, setOpen] = useState<Set<string>>(() => new Set())
  const [notice, setNotice] = useState<string>()
  const [busy, setBusy] = useState(false)
  const tree = useRef<HTMLUListElement>(null)
  useEffect(() => {
    let live = true
    Promise.resolve().then(() => api().repos.folders({ generation })).then(value => {
      if (!live) return
      setFolders(value.folders)
      setOpen(new Set(value.folders.flatMap(folder => folder.nodes.filter(node => node.parent === null).map(node => folder.id + ':' + node.id))))
    }, () => { if (live) setNotice('Не удалось прочитать список папок.') })
    return () => { live = false }
  }, [generation])
  const shown = useMemo(() => rows(folders ?? [], open), [folders, open])
  const current = selected.kind === 'registry' ? 'registry' : selected.folder + ':' + selected.node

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
      setSelected({ kind: 'node', folder: added.id, node: root.id })
      if (!added.repositories) setNotice('В папке не нашлось репозиториев Git.')
    }
  })
  const scan = (folder: string) => act(async () => setFolders((await api().repos.scanFolder({ generation, folder })).folders))
  // A folder with Flow's branches stays until the person agrees to remove them with it.
  const [held, hold] = useState<string>()
  const remove = (folder: string, branches = false) => act(async () => {
    const result = await api().repos.removeFolder({ generation, folder, ...(branches && { branches: true as const }) })
    setFolders(result.folders)
    if (result.refused) {
      setNotice(refusals[result.refused])
      if (result.refused === 'branches') hold(folder)
      return
    }
    hold(undefined)
    setSelected({ kind: 'registry' })
  })
  function choose(row: Row | 'registry') {
    setSelected(row === 'registry' ? { kind: 'registry' } : { kind: 'node', folder: row.folder, node: row.node?.id ?? '' })
  }
  function toggle(id: string, value?: boolean) {
    setOpen(previous => {
      const next = new Set(previous)
      if (value ?? !next.has(id)) next.add(id); else next.delete(id)
      return next
    })
  }
  function keys(event: KeyboardEvent) {
    const ids = ['registry', ...shown.map(row => row.id)]
    const index = ids.indexOf(current)
    const row = shown.find(item => item.id === current)
    const focus = (id: string) => {
      const next = shown.find(item => item.id === id)
      choose(next ?? 'registry')
      requestAnimationFrame(() => tree.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`)?.focus())
    }
    if (event.key === 'ArrowDown' && index < ids.length - 1) focus(ids[index + 1]!)
    else if (event.key === 'ArrowUp' && index > 0) focus(ids[index - 1]!)
    else if (event.key === 'Home') focus(ids[0]!)
    else if (event.key === 'End') focus(ids.at(-1)!)
    else if (event.key === 'ArrowRight' && row?.branch) {
      if (!open.has(row.id)) toggle(row.id, true); else if (ids[index + 1]) focus(ids[index + 1]!)
    } else if (event.key === 'ArrowLeft' && row) {
      if (row.branch && open.has(row.id)) toggle(row.id, false)
      else if (row.node?.parent) focus(row.folder + ':' + row.node.parent)
    } else return
    event.preventDefault()
  }

  const folder = selected.kind === 'node' ? folders?.find(item => item.id === selected.folder) : undefined
  const node = selected.kind === 'node' ? folder?.nodes.find(item => item.id === selected.node) : undefined
  return <div className="repos-layout">
    <nav className="repos-tree" aria-label="Репозитории и папки">
      <header>
        <h2>Папки</h2>
        <Button variant="icon" aria-label="Добавить папку" title="Добавить папку" disabled={busy} onClick={add}><FolderOpen size={20} /></Button>
      </header>
      <ul role="tree" aria-label="Репозитории и папки" ref={tree} onKeyDown={keys}>
        <li role="treeitem" aria-level={1} aria-selected={current === 'registry'} tabIndex={current === 'registry' ? 0 : -1} data-row="registry"
          onClick={() => choose('registry')}>
          <span className="repos-row"><span className="repos-toggle" /><GitBranch size={20} /><span>Подключённые</span></span>
        </li>
        {shown.map(row => <li key={row.id} role="treeitem" aria-level={row.level} aria-selected={row.id === current}
          aria-expanded={row.branch ? open.has(row.id) : undefined} tabIndex={row.id === current ? 0 : -1} data-row={row.id}
          data-kind={row.repository ? 'repository' : 'folder'} onClick={() => choose(row)}>
          <span className="repos-row" style={{ paddingInlineStart: (row.level - 1) * 16 }}>
            <span className="repos-toggle" onClick={event => { if (row.branch) { event.stopPropagation(); toggle(row.id) } }}>
              {row.branch && <ChevronRight size={20} />}
            </span>
            {row.repository ? <GitBranch size={20} /> : <Folder size={20} />}
            <span>{row.label}</span>
          </span>
        </li>)}
      </ul>
      {folders && !folders.length && <div className="repos-empty">
        <p>Добавьте папку, где лежат ваши репозитории: «Поток» покажет их деревом.</p>
        <Button variant="tonal" disabled={busy} onClick={add}><FolderOpen size={20} />Добавить папку</Button>
      </div>}
      {notice && <p className="repos-notice" role="status">{notice}</p>}
    </nav>
    <section className="repos-detail" aria-label="Сведения">
      {selected.kind === 'registry' ? registry : !folder || !node ? <p className="repos-quiet">Выберите папку или репозиторий.</p> :
        node.kind === 'repository' ? <RepositoryView key={folder.id + node.id} generation={generation} folder={folder} node={node} /> :
          <FolderView folder={folder} node={node} busy={busy} scan={() => scan(folder.id)} remove={() => remove(folder.id)}
            held={held === folder.id} removeAll={() => remove(folder.id, true)} />}
    </section>
  </div>
}

function FolderView({ folder, node, busy, scan, remove, held, removeAll }: {
  folder: LocalFolder; node: LocalNode; busy: boolean; scan: () => void; remove: () => void; held: boolean; removeAll: () => void
}) {
  const root = node.parent === null
  const below = useMemo(() => {
    const ids = new Set([node.id])
    let count = 0
    for (const item of folder.nodes) if (item.parent && ids.has(item.parent)) { ids.add(item.id); if (item.kind === 'repository') count++ }
    return count
  }, [folder, node])
  return <div className="repos-view">
    <header><h2>{node.name}</h2>{folder.state === 'missing' && <Chip>Папка не найдена</Chip>}</header>
    {root && <p className="repos-place"><code>{folder.place}</code></p>}
    {folder.state === 'missing' ? <p>Папки нет на месте или на её месте другая. Верните её или уберите из списка.</p> :
      <p>{below ? plural(below, 'репозиторий', 'репозитория', 'репозиториев') + ' внутри.' : 'Репозиториев внутри нет.'}</p>}
    {root && folder.truncated && <p className="repos-quiet">Папка большая: показана только её часть.</p>}
    {root && (folder.skipped.links > 0 || folder.skipped.modules > 0 || folder.skipped.devices > 0) && <p className="repos-quiet">
      Не просмотрены: {[folder.skipped.links && plural(folder.skipped.links, 'ссылка', 'ссылки', 'ссылок'),
        folder.skipped.modules && plural(folder.skipped.modules, 'папка node_modules', 'папки node_modules', 'папок node_modules'),
        folder.skipped.devices && plural(folder.skipped.devices, 'папка на другом диске', 'папки на другом диске', 'папок на другом диске')]
        .filter(Boolean).join(', ')}.
    </p>}
    {root && <div className="repos-actions">
      <Button variant="tonal" disabled={busy} onClick={scan}><RefreshCw size={20} />Обновить</Button>
      <Button variant="text" disabled={busy} onClick={remove}><Trash2 size={20} />Убрать из списка</Button>
    </div>}
    {root && <p className="repos-quiet">Файлы на диске остаются на месте: «Поток» только убирает папку из списка.</p>}
    {root && held && <div className="branch-conflict" role="alert">
      <p>В репозиториях этой папки есть ветки «Потока». Их рабочие копии и коммиты, которые не отправлены, пропадут вместе с папкой.</p>
      <div className="repos-actions"><Button variant="primary" disabled={busy} onClick={removeAll}><Trash2 size={20} />Убрать вместе с ветками</Button></div>
    </div>}
  </div>
}

function RepositoryView({ generation, folder, node }: { generation: number; folder: LocalFolder; node: LocalNode }) {
  const [info, setInfo] = useState<LocalRepository>()
  const [failed, setFailed] = useState(false)
  const [tab, setTab] = useState<RepositoryTab>('overview')
  const [serial, setSerial] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  const place = { generation, folder, node }
  const branches = useBranches(place)
  useEffect(() => {
    let live = true
    Promise.resolve().then(() => api().repos.local({ generation, folder: folder.id, node: node.id })).then(value => { if (live) { setInfo(value); setFailed(false) } },
      () => { if (live) setFailed(true) })
    return () => { live = false }
  }, [generation, folder.id, node.id, serial])
  function moveTab(event: KeyboardEvent) {
    const index = repositoryTabs.findIndex(([id]) => id === tab)
    const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: repositoryTabs.length - 1 }[event.key]
    if (next === undefined) return
    event.preventDefault()
    const [id] = repositoryTabs[(next + repositoryTabs.length) % repositoryTabs.length]!
    setTab(id)
    list.current?.querySelector<HTMLElement>('#repo-tab-' + id)?.focus()
  }
  return <div className="repos-view">
    <header>
      <h2>{node.name}</h2>
      <Button variant="icon" aria-label="Обновить сведения" title="Обновить сведения" onClick={() => setSerial(value => value + 1)}><RefreshCw size={20} /></Button>
    </header>
    <div role="tablist" aria-label="Разделы репозитория" className="repos-tabs" ref={list} onKeyDown={moveTab}>
      {repositoryTabs.map(([id, label]) => <button key={id} type="button" role="tab" id={'repo-tab-' + id} aria-selected={id === tab}
        aria-controls="repo-tab-body" tabIndex={id === tab ? 0 : -1} onClick={() => setTab(id)}>{label}</button>)}
    </div>
    <div id="repo-tab-body" role="tabpanel" aria-labelledby={'repo-tab-' + tab}>
      {failed ? <p>Не удалось прочитать репозиторий.</p> : !info ? <p className="repos-quiet">Читаем репозиторий…</p> :
        info.state === 'unavailable' ? <p>{{ missing: 'Репозитория нет на месте. Обновите папку.', git: 'Git не смог прочитать этот репозиторий. Если инструменты разработчика macOS не установлены, установите их командой xcode-select --install.',
          foreign: 'Данные Git этого репозитория лежат вне выбранной папки, поэтому «Поток» их не читает.' }[info.reason]}</p> :
          tab === 'overview' ? <Overview info={info} /> :
            tab === 'options' ? <OptionsTab branches={branches} where={info.place} /> :
              tab === 'branches' ? <BranchesTab place={place} branches={branches} /> : <FilesTab place={place} branches={branches} />}
    </div>
  </div>
}

function Overview({ info }: { info: Extract<LocalRepository, { state: 'ready' }> }) {
  const date = info.head && new Date(info.head.date).toLocaleString('ru-RU', { dateStyle: 'medium', timeStyle: 'short' })
  return <div className="repos-facts">
    <dl>
      <dt>Ветка</dt><dd>{info.branch ?? 'Не на ветке (detached HEAD)'}</dd>
      <dt>Последний коммит</dt><dd>{info.head ? <>
        <span>{info.head.subject || 'Без описания'}</span>
        <small><code>{info.head.id.slice(0, 8)}</code> · {info.head.author} · {date}</small>
      </> : 'Коммитов пока нет'}</dd>
      <dt>Удалённый адрес</dt><dd>{info.remote ? <code>{info.remote}</code> : 'Не задан'}</dd>
      <dt>Язык</dt><dd>{info.languages.length ? <span className="repos-languages">{info.languages.map(item =>
        <Chip key={item.name}>{item.name} {Math.round(item.share * 100)}%</Chip>)}</span> : 'Не определён'}</dd>
      <dt>Путь</dt><dd><code>{info.place}</code></dd>
    </dl>
    <h3>Изменения{info.changes.files.length > 0 && <small>{plural(info.changes.files.length, 'файл', 'файла', 'файлов')}{info.changes.truncated && ' и больше'}</small>}</h3>
    {info.changes.files.length ? <ul className="repos-changes">{info.changes.files.map(file => <li key={file.path}>
      <span className="file-status" data-status={file.status} title={statusNames[file.status][1]}>{statusNames[file.status][0]}</span>
      <code>{file.path}</code>
    </li>)}</ul> : <p className="repos-quiet">Рабочая копия совпадает с последним коммитом.</p>}
  </div>
}
