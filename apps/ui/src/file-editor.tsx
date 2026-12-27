import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { flushSync } from 'react-dom'
import { Button, Chip, Notice } from '@flow/design-system'
import type { BranchFile } from '@flow/shared'
import { CodeEditor } from './code-editor'
import { Save } from './icons'
import { api, type Repo } from './repo-data'
import './code-editor.css'

// S7-11: a file of Flow's copy of a branch. A save names the version the person opened: a change on disk meanwhile is shown, not lost.

type Text = Extract<BranchFile, { kind: 'text' }>
/** `serial`: a new text from disk gets a new editor. */
type Opened = { file: BranchFile; draft: string; serial: number; conflict?: Text }
const unsaved = ({ file, draft, conflict }: Opened) => !!conflict || (file.kind === 'text' ? draft !== file.text : file.kind === 'missing' && draft !== '')
/** Text the person has not saved yet, by copy and file: it stays when they open another file or leave the screen. */
const drafts = new Map<string, Opened>()
// Files whose save has not answered yet: their draft is kept until it does.
const saving = new Set<string>()
const keyOf = (copy: string, path: string) => copy + '\0' + path
/** Files of a copy with text that is not saved: a commit would not take it. */
export const unsavedIn = (copy: string) => [...drafts].filter(([key, opened]) => key.startsWith(keyOf(copy, '')) && unsaved(opened)).map(([key]) => key.slice(copy.length + 1))

/** `fresh`: the person makes this file. `say`: a word that outlasts the file, for an answer that comes when another one is open. */
export function FileEditor({ repo, copy, path, fresh, say, saved }: {
  repo: Repo; copy: string; path: string; fresh?: boolean; say: (text: string | undefined) => void; saved: (made: boolean) => void
}) {
  const key = keyOf(copy, path)
  const [opened, setOpened] = useState<Opened | undefined>(() => drafts.get(key))
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const live = useRef(false)
  useEffect(() => { live.current = true; return () => { live.current = false } }, [])
  useEffect(() => {
    if (opened) return say('Несохранённый текст этого файла на месте.')
    void Promise.resolve().then(() => api().repos.read({ ...repo.ref, branch: copy, path })).then(file => {
      if (live.current) setOpened({ file, draft: file.kind === 'text' ? file.text : '', serial: 0 })
    }, () => { if (live.current) setFailed(true) })
  }, [])
  useEffect(() => {
    if (!opened) return
    if (unsaved(opened) || saving.has(key)) drafts.set(key, opened); else drafts.delete(key)
  })
  if (failed) return <Notice kind="warning">Не удалось открыть файл.</Notice>
  if (!opened) return <p className="repos-quiet" role="status">Открываем файл…</p>
  const { file, conflict } = opened
  const made = file.kind === 'missing' && (fresh || opened.draft !== '')
  const editable = file.kind === 'text' || made
  const changed = made || unsaved(opened)

  async function save(force = false) {
    if (!opened || !editable || busy) return
    setBusy(true)
    say(undefined)
    const version = force && conflict ? conflict.version : file.kind === 'text' ? file.version : null
    // What went to disk: the person may go on typing while it is saved.
    const text = opened.draft
    // The answer may come when another file is open: then the kept draft of this one learns it.
    const apply = (change: (value: Opened) => Opened) => {
      if (live.current) return setOpened(current => current && change(current))
      const kept = drafts.get(key), next = kept && change(kept)
      if (next && unsaved(next)) drafts.set(key, next); else drafts.delete(key)
    }
    const tell = (text: string) => say(live.current ? text : `${path}: ${text}`)
    saving.add(key)
    try {
      const result = await api().repos.write({ ...repo.ref, branch: copy, path, text, version })
      if (result.saved) {
        apply(value => ({ ...value, file: { kind: 'text', text, version: result.version }, conflict: undefined }))
        if (live.current) tell('Сохранено в копии ветки.')
        saved(file.kind === 'missing')
      } else if (result.current.kind === 'text') {
        // The person's text stays in the editor; the one on disk is shown next to it.
        const current = result.current
        apply(value => ({ ...value, conflict: current }))
        if (!live.current) tell('Файл изменился на диске. Ваш текст сохранён в редакторе: откройте файл и выберите версию.')
      } else if (result.current.kind === 'missing') {
        // The file is gone from disk: the next save makes it again with the person's text.
        apply(value => ({ ...value, file: { kind: 'missing' }, conflict: undefined }))
        tell('Файла больше нет на диске. Ваш текст остался в редакторе: «Сохранить» создаст файл заново.')
      } else tell('На месте файла теперь двоичный или слишком большой файл. Ваш текст остался в редакторе: скопируйте его.')
    } catch { tell('Не удалось сохранить. Ваш текст остался в редакторе.') } finally {
      saving.delete(key)
      if (live.current) setBusy(false)
    }
  }
  function keys(event: KeyboardEvent) {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.code !== 'KeyS') return
    event.preventDefault()
    if (changed && !conflict) void save()
  }
  return <section className="file-view" aria-label="Файл" onKeyDown={keys}>
    <header><code>{path}</code>{changed && <Chip>Не сохранено</Chip>}
      {editable && <Button variant="tonal" disabled={busy || !changed || !!conflict} onClick={() => void save()}><Save size={20} />Сохранить</Button>}
    </header>
    {file.kind === 'binary' ? <p className="repos-quiet">Двоичный файл: его содержимое здесь не показывается.</p> :
      file.kind === 'large' ? <p className="repos-quiet">Файл больше 1 МБ: откройте его в своём редакторе.</p> :
      !editable ? <p className="repos-quiet">Этого файла в копии ветки нет. Возможно, в вашей папке он ещё не закоммичен.</p> : <>
        {conflict && <Notice kind="warning" action={<>
          <Button variant="text" disabled={busy} onClick={() => setOpened({ file: conflict, draft: conflict.text, serial: opened.serial + 1 })}>Взять с диска</Button>
          <Button variant="tonal" disabled={busy} onClick={() => void save(true)}>Сохранить мою поверх</Button>
        </>}>Файл изменился на диске, пока вы его правили. Ваш текст остался в редакторе, версия с диска — ниже.</Notice>}
        <CodeEditor key={opened.serial} text={opened.draft} path={path} label={'Текст файла ' + path}
          // Drawn at once: Cmd+S right after a letter saves that letter too.
          onChange={draft => flushSync(() => setOpened(current => current && { ...current, draft }))} />
        {conflict && <details className="file-disk" open>
          <summary>Версия на диске</summary>
          <CodeEditor key={conflict.version} text={conflict.text} path={path} label={'Версия на диске ' + path} readOnly />
        </details>}
      </>}
  </section>
}
