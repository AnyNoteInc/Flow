import { useEffect, useRef, useState } from 'react'
import { Button, Dialog, Field, Notice, SearchSelect, Textarea } from '@flow/design-system'
import { scopeName, type IndexedMemory, type MemoryAreaRow, type MemoryChange, type MemoryScope } from '@flow/shared'
import { areaName, failure, refusals, selectedIn, useMemoryAreas } from './memory-data'
import './memory.css'

const limit = 1200
const fresh = 'new'
const kinds: Record<MemoryScope['kind'], string> = {
  topic: 'Дело', user: 'Учитывают все процессы', people: 'Агенты эти заметки не видят', workflow: 'Процесс', agent: 'Роль', repo: 'Репозиторий', team: 'Команда',
}
const order: MemoryScope['kind'][] = ['topic', 'user', 'people', 'workflow', 'agent', 'repo']
/** A new matter first, then everything a note can belong to. */
export function targets(areas: readonly MemoryAreaRow[]) {
  return [{ value: fresh, label: 'Новое дело', description: undefined as string | undefined },
    ...order.flatMap(kind => areas.filter(({ scope }) => scope.kind === kind).map(({ scope, title, closed }) =>
      ({ value: scopeName(scope), label: title, description: closed ? 'Репозиторий · агенты заметку не увидят' : kinds[kind] })))]
}

/** Writes a note or changes one. The text of an answer comes with the `session` it was kept from. */
export function NoteDialog({ generation, areas, row, area, text: given = '', session, close, saved }: {
  generation: number; areas: readonly MemoryAreaRow[]; row?: IndexedMemory
  /** Where the note goes unless the person says otherwise. */ area?: MemoryScope
  text?: string; session?: string; close: () => void; saved: (where: string) => void
}) {
  const [target, aim] = useState(area ? scopeName(area) : fresh)
  const [title, name] = useState('')
  const [text, write] = useState(row?.entry.text ?? given)
  const [until, date] = useState(row?.entry.expiresAt?.slice(0, 10) ?? '')
  const [busy, wait] = useState(false)
  const [problem, tell] = useState<string>()
  // The window opens with the focus on its first control; the person came to write.
  const first = useRef<HTMLDivElement>(null)
  useEffect(() => first.current?.querySelector<HTMLElement>('input:not([type=date], [aria-hidden]), textarea')?.focus(), [])
  const ready = !!text.trim() && (!!row || target !== fresh || !!title.trim())
  async function save() {
    const api = window.flow
    if (!api || busy || !ready) return
    wait(true)
    tell(undefined)
    const expiresAt = until ? until + 'T23:59:59.999Z' : null
    try {
      const known = areas.find(({ scope }) => scopeName(scope) === target)?.scope
      const result: MemoryChange = row ?
        await api.memory.update({ generation, input: { id: row.entry.id, revision: row.revision, text, pinned: row.entry.pinned, expiresAt } }) :
        await api.memory.add({ generation, target: known ?? { kind: 'topic', title }, text, expiresAt, session })
      if (result.ok) saved(known || row ? areaName(result.scope, areas) : 'Дело «' + title.trim() + '»')
      else { tell(refusals[result.reason]); wait(false) }
    } catch { tell(failure); wait(false) }
  }
  return <Dialog title={row ? 'Изменить заметку' : 'Новая заметка'} busy={busy} onClose={close} onSubmit={() => void save()} actions={<>
    <Button variant="text" disabled={busy} onClick={close}>Отмена</Button>
    <Button variant="primary" type="submit" disabled={busy || !ready}>Сохранить</Button>
  </>}>
    <div ref={first} className="note-form">
      {!row && <label>Куда<SearchSelect aria-label="Куда сохранить" options={targets(areas)} value={target} onChange={aim} search="Найти раздел памяти" /></label>}
      {!row && target === fresh && <label>Название дела<Field maxLength={80} placeholder="Почта, проект или переписка" value={title}
        onChange={event => name(event.target.value)} /></label>}
      <label>Заметка<Textarea rows={5} value={text} aria-describedby={text.length > limit ? 'note-length' : undefined}
        onChange={event => write(event.target.value)} /></label>
      {text.length > limit && <small id="note-length">{text.length.toLocaleString('ru-RU')} знаков, а помещается {limit.toLocaleString('ru-RU')}.</small>}
      <label>Помнить до (необязательно)<Field type="date" value={until} onChange={event => date(event.target.value)} /></label>
      {problem && <Notice kind="error">{problem}</Notice>}
    </div>
  </Dialog>
}

/** S8-09: keeps an answer of the chat in the notes, or the part of it the person selected. */
export function KeepAnswer({ generation, session }: { generation: number; session: string }) {
  const [draft, open] = useState<string>()
  const [where, tell] = useState<string>()
  const { areas, failed } = useMemoryAreas(draft === undefined ? undefined : generation)
  return <>
    <Button variant="text" className="keep-answer" onClick={event => {
      const answer = event.currentTarget.closest('article')?.querySelector<HTMLElement>('.markdown')
      tell(undefined)
      open(selectedIn(answer) || answer?.innerText.trim() || '')
    }}>Запомнить</Button>
    {where && <small role="status">Сохранено: {where}</small>}
    {draft !== undefined && areas?.state === 'ready' && <NoteDialog generation={generation} areas={areas.areas} text={draft} session={session}
      close={() => open(undefined)} saved={name => { open(undefined); tell(name) }} />}
    {draft !== undefined && (failed || (areas && areas.state !== 'ready')) && <small role="alert">Память сейчас закрыта. <a href="#/memory">Почему?</a></small>}
  </>
}
