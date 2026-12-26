import { useState } from 'react'
import { Button } from '@flow/design-system'
import type { ChangedFile, FileDiff, ViewAnswer } from '@flow/shared'
import { useView, ViewProblem } from './repo-data'

export const statusNames: Record<ChangedFile['status'], [string, string]> = {
  added: ['A', 'Новый'], modified: ['M', 'Изменён'], deleted: ['D', 'Удалён'], typechange: ['T', 'Сменил тип'],
}

/** A diff as lines. A long one is shown in parts, so that the window stays responsive. */
export const diffPage = 2000
export function diffLines(text: string) {
  // What git says about the file stands before its first hunk; inside a hunk `--- x` is a removed line.
  let inside = false
  return text.replace(/\n$/, '').split('\n').map(line => {
    if (line.startsWith('@@')) inside = true
    else if (line.startsWith('diff --git ')) inside = false
    return { line, kind: line.startsWith('@@') ? 'hunk' : !inside ? 'meta' : line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : 'context' }
  })
}
export function DiffText({ text }: { text: string }) {
  const lines = diffLines(text)
  const [shown, show] = useState(diffPage)
  return <div className="diff-text">
    <pre>{lines.slice(0, shown).map(({ line, kind }, index) => <span key={index} data-kind={kind}>{line + '\n'}</span>)}</pre>
    {lines.length > shown && <Button variant="tonal" onClick={() => show(value => value + diffPage)}>
      Показать ещё {Math.min(diffPage, lines.length - shown)} из {lines.length - shown} строк</Button>}
  </div>
}

/** S8-12: the lines of a diff without its head: the row above it already names the file. A change of mode has only the head. */
export const diffBody = (text: string) => { const at = text.search(/^@@ /m); return at < 0 ? text : text.slice(at) }
type ReadDiff = (path: string) => Promise<ViewAnswer<FileDiff>>
function FileChange({ path, read, serial }: { path: string; read: ReadDiff; serial?: number }) {
  const view = useView(path, () => read(path), serial)
  const diff = view.value
  if (view.reason) return <ViewProblem view={view} />
  return !diff ? <p className="repos-quiet" role="status">Читаем изменения…</p> :
    diff.kind === 'binary' ? <p className="repos-quiet">Двоичный файл: его содержимое здесь не показывается.</p> :
    diff.kind === 'large' ? <p className="repos-quiet">Изменения слишком большие, чтобы показать их здесь.</p> :
    <DiffText text={diffBody(diff.text)} />
}
/** Changed files, each opening into its diff. `serial`: grows when they may have changed again. */
export function ChangedFiles({ files, label, read, serial }: { files: readonly ChangedFile[]; label: string; read: ReadDiff; serial?: number }) {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set())
  const toggle = (path: string) => setOpen(previous => { const next = new Set(previous); if (!next.delete(path)) next.add(path); return next })
  return <ul className="changed-files" aria-label={label}>{files.map(file => <li key={file.path}>
    {file.nested ? <div>
      <span className="file-status" data-status={file.status} aria-hidden>{statusNames[file.status][0]}</span><code>{file.path}</code>
      <small>вложенный репозиторий · в коммит не войдёт</small>
    </div> : <button type="button" aria-expanded={open.has(file.path)} onClick={() => toggle(file.path)}
      aria-label={file.path + ' · ' + statusNames[file.status][1] + (file.added !== undefined ? ' · +' + file.added + ' −' + file.removed : '')}>
      <span className="file-status" data-status={file.status} title={statusNames[file.status][1]}>{statusNames[file.status][0]}</span><code>{file.path}</code>
      <small>{file.binary ? 'двоичный' : file.large ? 'большой' : file.added !== undefined && <><span data-sign="+">+{file.added}</span> <span data-sign="-">−{file.removed}</span></>}</small>
    </button>}
    {open.has(file.path) && <FileChange path={file.path} read={read} serial={serial} />}
  </li>)}</ul>
}
