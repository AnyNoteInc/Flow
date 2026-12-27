import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Field } from '@flow/design-system'
import type { FoundFiles, RepositoryListing, ViewAnswer } from '@flow/shared'
import { ChevronRight, File, Folder, Link } from './icons'
import { problemText, useKept, useView, ViewProblem, type ViewReason } from './repo-data'

type Entry = RepositoryListing['entries'][number]
type Listing = { entries: Entry[]; truncated: boolean }
type Row = { path: string; level: number; parent: string } & ({ entry: Entry } | { entry?: undefined; note: string })

/** The rows of the tree in the order they show: what is open, and a word where a folder has more or could not be read. */
export function treeRows(listings: ReadonlyMap<string, Listing | ViewReason>, open: ReadonlySet<string>) {
  const rows: Row[] = []
  const walk = (parent: string, level: number) => {
    const listing = listings.get(parent)
    const note = (text: string) => rows.push({ path: parent + '/', level, parent, note: text })
    if (!listing) return note('Читаем…')
    if (typeof listing === 'string') return note(problemText(listing))
    for (const entry of listing.entries) {
      const path = parent ? parent + '/' + entry.name : entry.name
      rows.push({ path, level, parent, entry })
      if (entry.kind === 'folder' && open.has(path)) walk(path, level + 1)
    }
    if (listing.truncated) note('Показаны первые ' + listing.entries.length + '.')
  }
  walk('', 1)
  return rows
}
/** The folders above a file, the outermost first. */
export const foldersOf = (path: string) => path.split('/').slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join('/'))

/** Files by folder, and by name once something is typed. `id` names whose files they are, and is the key too: open folders are remembered by it. */
export function FileTree({ id, label, serial, selected, load, find, onOpen }: {
  id: string; label: string; serial: number; selected?: string
  load: (dir: string) => Promise<ViewAnswer<Listing>>; find: (query: string) => Promise<ViewAnswer<FoundFiles>>; onOpen: (path: string) => void
}) {
  const [listings, setListings] = useState<ReadonlyMap<string, Listing | ViewReason>>(() => new Map())
  const [open, setOpen] = useKept<ReadonlySet<string>>('tree ' + id, new Set())
  const [focused, focus] = useState<string>()
  const [query, setQuery] = useState('')
  const asked = useRef(new Map<string, number>())
  const tree = useRef<HTMLUListElement>(null)
  // A file opened from elsewhere shows where it lies.
  useEffect(() => {
    if (selected) setOpen(previous => foldersOf(selected).every(dir => previous.has(dir)) ? previous : new Set([...previous, ...foldersOf(selected)]))
  }, [selected])
  // Each open folder is asked for once, and again when the repository is read anew.
  const live = useRef(false)
  useEffect(() => { live.current = true; return () => { live.current = false } }, [])
  useEffect(() => {
    const put = (dir: string, value: Listing | ViewReason) => { if (live.current && asked.current.get(dir) === serial) setListings(previous => new Map(previous).set(dir, value)) }
    const read = (dir: string) => void Promise.resolve().then(() => load(dir)).then(answer => {
      if (answer.ok) put(dir, answer.value)
      else if (answer.reason !== 'replaced') put(dir, answer.reason)
      else setTimeout(() => { if (live.current && asked.current.get(dir) === serial) read(dir) }, 400)
    }, () => put(dir, 'failed'))
    for (const dir of ['', ...open]) if (asked.current.get(dir) !== serial) { asked.current.set(dir, serial); read(dir) }
  }, [open, serial])
  const toggle = (path: string, value: boolean) => setOpen(previous => { const next = new Set(previous); if (value) next.add(path); else next.delete(path); return next })
  const rows = treeRows(listings, open)
  const entries = rows.filter(row => row.entry)
  const at = entries.find(row => row.path === focused) ?? entries.find(row => row.path === selected) ?? entries[0]
  function press(row: Row) {
    focus(row.path)
    if (row.entry?.kind === 'folder') toggle(row.path, !open.has(row.path)); else onOpen(row.path)
  }
  function keys(event: KeyboardEvent) {
    const index = entries.findIndex(row => row === at), row = entries[index]
    if (!row || event.metaKey || event.ctrlKey || event.altKey) return
    const folder = row.entry?.kind === 'folder', shown = open.has(row.path)
    const go = (next: Row | undefined) => {
      if (!next) return
      focus(next.path)
      requestAnimationFrame(() => tree.current?.querySelector<HTMLElement>(`[data-path="${CSS.escape(next.path)}"]`)?.focus())
    }
    if (event.key === 'ArrowDown') go(entries[index + 1])
    else if (event.key === 'ArrowUp') go(entries[index - 1])
    else if (event.key === 'Home') go(entries[0])
    else if (event.key === 'End') go(entries.at(-1))
    else if (event.key === 'Enter' || event.key === ' ') press(row)
    else if (event.key === 'ArrowRight' && folder) { if (shown) go(entries[index + 1]); else toggle(row.path, true) }
    else if (event.key === 'ArrowLeft') { if (folder && shown) toggle(row.path, false); else go(entries.find(item => item.path === row.parent)) }
    else return
    event.preventDefault()
  }
  return <div className="file-tree">
    <Field type="search" aria-label="Найти файл" placeholder="Найти файл" value={query} maxLength={200} spellCheck={false} onChange={event => setQuery(event.target.value)} />
    {query.trim() ? <Found query={query.trim()} find={find} serial={serial} selected={selected} onOpen={onOpen} /> :
      <ul role="tree" aria-label={label} ref={tree} onKeyDown={keys}>{rows.map(row => row.entry ?
        <li key={row.path} role="treeitem" aria-level={row.level} aria-selected={row.path === selected} aria-label={row.entry.name}
          aria-expanded={row.entry.kind === 'folder' ? open.has(row.path) : undefined} tabIndex={row === at ? 0 : -1} data-path={row.path} onClick={() => press(row)}>
          <span className="file-row" style={{ paddingInlineStart: (row.level - 1) * 12 }}>
            <span className="repos-toggle">{row.entry.kind === 'folder' && <ChevronRight size={18} />}</span>
            {row.entry.kind === 'folder' ? <Folder size={18} /> : row.entry.kind === 'link' ? <Link size={18} /> : <File size={18} />}
            <span title={row.entry.name}>{row.entry.name}</span>
          </span>
        </li> : <li key={row.path} role="none" className="file-note" style={{ paddingInlineStart: (row.level - 1) * 12 + 28 }}>{row.note}</li>)}
      </ul>}
  </div>
}

function Found({ query, find, serial, selected, onOpen }: { query: string; find: (query: string) => Promise<ViewAnswer<FoundFiles>>; serial: number; selected?: string; onOpen: (path: string) => void }) {
  const [settled, settle] = useState(query)
  useEffect(() => { const timer = setTimeout(() => settle(query), 200); return () => clearTimeout(timer) }, [query])
  const view = useView(settled, () => find(settled), serial)
  const found = view.value
  if (view.reason) return <ViewProblem view={view} />
  if (!found) return <p className="file-note" role="status">Ищем…</p>
  if (!found.files.length) return <p className="file-note" role="status">Таких файлов нет.</p>
  return <>
    <ul className="file-found" aria-label="Найденные файлы">{found.files.map(path => <li key={path}>
      <button type="button" aria-current={path === selected || undefined} title={path} onClick={() => onOpen(path)}>
        <span>{path.split('/').at(-1)}</span>{path.includes('/') && <small>{path.slice(0, path.lastIndexOf('/'))}</small>}
      </button>
    </li>)}</ul>
    {(found.total > found.files.length || found.truncated) && <p className="file-note">Показаны первые {found.files.length}. Уточните запрос.</p>}
  </>
}
