import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { Button } from '@flow/design-system'
import type { ChangedFile, ChatState, FileDiff, WorkingCopyChanges } from '@flow/shared'
import { ContextView } from './chat-context'
import { RefreshCw, X } from './icons'
import { Terminals } from './terminal'
import { BrowserPanel } from './browser'

export type PanelTab = 'changes' | 'terminal' | 'browser' | 'context'
const tabs: [PanelTab, string][] = [['changes', 'Изменения'], ['terminal', 'Терминал'], ['browser', 'Браузер'], ['context', 'Контекст']]
export const panelWidth = { min: 300, max: 760, initial: 400 }
const stored = 'flow.workPanel.width'
const clamp = (width: number) => Math.round(Math.min(panelWidth.max, Math.max(panelWidth.min, width)))

/** The width the person gave the panel last time. */
export function useWidth() {
  const [width, setWidth] = useState(() => {
    try { return clamp(Number(localStorage.getItem(stored)) || panelWidth.initial) } catch { return panelWidth.initial }
  })
  function resize(next: number) {
    const value = clamp(next)
    setWidth(value)
    try { localStorage.setItem(stored, String(value)) } catch { /* The width is a convenience. */ }
  }
  return [width, resize] as const
}

/** The panel beside the chat: what the session changed and what it holds. */
export function WorkPanel({ state, mcp, tab, choose, close, width, resize }: {
  state: ChatState; /** A personal chat here may get MCP tools. */ mcp: boolean; tab: PanelTab; choose: (tab: PanelTab) => void; close: () => void; width: number; resize: (width: number) => void
}) {
  const drag = useRef<{ x: number; width: number } | undefined>(undefined)
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => { list.current?.querySelector<HTMLElement>('[aria-selected=true]')?.focus() }, [])
  function keys(event: KeyboardEvent) {
    const step = event.shiftKey ? 64 : 16
    const next = { ArrowLeft: width + step, ArrowRight: width - step, Home: panelWidth.max, End: panelWidth.min }[event.key]
    if (next === undefined) return
    event.preventDefault()
    resize(next)
  }
  function move(event: PointerEvent) {
    if (drag.current) resize(drag.current.width + drag.current.x - event.clientX)
  }
  function moveTab(event: KeyboardEvent) {
    const index = tabs.findIndex(([id]) => id === tab)
    const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: tabs.length - 1 }[event.key]
    if (next === undefined) return
    event.preventDefault()
    const [id] = tabs[(next + tabs.length) % tabs.length]!
    choose(id)
    list.current?.querySelector<HTMLElement>('#panel-tab-' + id)?.focus()
  }
  return <aside className="work-panel" aria-label="Рабочая панель" onKeyDown={event => { if (event.key === 'Escape' && !event.defaultPrevented) close() }}>
    <div className="panel-resize" role="separator" aria-orientation="vertical" aria-label="Ширина панели" tabIndex={0}
      aria-valuemin={panelWidth.min} aria-valuemax={panelWidth.max} aria-valuenow={width} onKeyDown={keys}
      onPointerDown={event => { event.currentTarget.setPointerCapture(event.pointerId); drag.current = { x: event.clientX, width } }}
      onPointerMove={move} onPointerUp={() => { drag.current = undefined }} onPointerCancel={() => { drag.current = undefined }} />
    <header>
      <div role="tablist" aria-label="Разделы панели" ref={list} onKeyDown={moveTab}>
        {tabs.map(([id, label]) => <button key={id} type="button" role="tab" id={'panel-tab-' + id} aria-selected={id === tab}
          aria-controls="panel-body" tabIndex={id === tab ? 0 : -1} onClick={() => choose(id)}>{label}</button>)}
      </div>
      <Button variant="icon" aria-label="Закрыть панель" title="Закрыть панель" onClick={close}><X size={20} /></Button>
    </header>
    <div id="panel-body" role="tabpanel" aria-labelledby={'panel-tab-' + tab} data-tab={tab}>
      {tab === 'changes' ? <Changes key={state.generation} state={state} /> : tab === 'terminal' ? <Terminals state={state} /> :
        tab === 'browser' ? <BrowserPanel chat={state} /> : <ContextView state={state} mcp={mcp} />}
    </div>
  </aside>
}

export const statusNames: Record<ChangedFile['status'], [string, string]> = {
  added: ['A', 'Новый'], modified: ['M', 'Изменён'], deleted: ['D', 'Удалён'], typechange: ['T', 'Сменил тип'],
}
type Opened = { copy: string; path: string; diff?: FileDiff; failed?: boolean }

function Changes({ state }: { state: ChatState }) {
  const [copies, setCopies] = useState<WorkingCopyChanges[]>()
  const [failed, setFailed] = useState(false)
  const [attempt, reload] = useState(0)
  const [opened, open] = useState<Opened>()
  const { threadId, generation, busy } = state
  const links = state.messages.length
  useEffect(() => {
    if (busy) return
    let active = true
    window.flow?.chat.changes({ threadId, generation }).then(next => {
      if (!active) return
      setCopies(next)
      setFailed(false)
    }, () => { if (active) setFailed(true) })
    return () => { active = false }
  }, [threadId, generation, busy, links, attempt])
  useEffect(() => {
    if (!opened || opened.diff || opened.failed) return
    let active = true
    window.flow?.chat.diff({ threadId, generation, copy: opened.copy, path: opened.path }).then(diff => {
      if (active) open(value => value?.path === opened.path && value.copy === opened.copy ? { ...value, diff } : value)
    }, () => { if (active) open(value => value && { ...value, failed: true }) })
    return () => { active = false }
  }, [opened, threadId, generation])
  if (opened) return <section className="file-diff" aria-label={'Изменения в ' + opened.path}>
    <header>
      <Button variant="text" onClick={() => open(undefined)}>К списку</Button>
      <code title={opened.path}>{opened.path}</code>
    </header>
    {opened.failed ? <p role="alert">Не удалось показать изменения. Файл мог измениться, обновите список.</p> :
      !opened.diff ? <p role="status">Читаем изменения…</p> :
      opened.diff.kind === 'binary' ? <p>Двоичный файл: его содержимое здесь не показывается.</p> :
      opened.diff.kind === 'large' ? <p>Изменения слишком большие для просмотра здесь. Откройте файл в редакторе.</p> :
      <DiffText text={opened.diff.text} />}
  </section>
  const empty = copies && !copies.some(copy => copy.files.length)
  return <div className="changes">
    <div className="changes-bar">
      <span role="status">{failed ? '' : !copies ? 'Проверяем рабочие копии…' : empty ? 'Изменённых файлов нет' :
        'Файлов: ' + copies.reduce((sum, copy) => sum + copy.files.length, 0)}</span>
      <Button variant="icon" aria-label="Обновить изменения" title="Обновить изменения" disabled={busy} onClick={() => reload(value => value + 1)}>
        <RefreshCw size={20} /></Button>
    </div>
    {failed && <p role="alert">Не удалось прочитать изменения рабочих копий.</p>}
    {copies && !copies.length && <p className="changes-empty">Здесь появятся файлы, которые изменили прогоны этой сессии.</p>}
    {copies?.map(copy => <section key={copy.id} aria-label={copy.title}>
      <h3>{copy.title}<small>{sum(copy.files)}</small></h3>
      {copy.files.length ? <ul>{copy.files.map(file => <li key={file.path}>
        {file.nested ? <span className="changes-nested">
          <span className="file-status" data-status={file.status} aria-hidden>{statusNames[file.status][0]}</span>
          <code>{file.path}</code>
          <small>вложенный репозиторий · не будет закоммичен</small>
        </span> : <button type="button" onClick={() => open({ copy: copy.id, path: file.path })}
          aria-label={file.path + ' · ' + statusNames[file.status][1] + (file.added !== undefined ? ' · +' + file.added + ' −' + file.removed : '')}>
          <span className="file-status" data-status={file.status} aria-hidden>{statusNames[file.status][0]}</span>
          <code>{file.path}</code>
          <small aria-hidden>{file.binary ? 'двоичный' : file.large ? 'большой' : <><span data-sign="+">+{file.added}</span> <span data-sign="-">−{file.removed}</span></>}</small>
        </button>}
      </li>)}</ul> : <p className="changes-empty">Рабочая копия совпадает с исходной версией.</p>}
      {copy.truncated && <p className="changes-empty">Показаны первые {copy.files.length} файлов.</p>}
    </section>)}
  </div>
}
function sum(files: ChangedFile[]) {
  const added = files.reduce((total, file) => total + (file.added ?? 0), 0)
  const removed = files.reduce((total, file) => total + (file.removed ?? 0), 0)
  return files.length ? '+' + added + ' −' + removed : ''
}

/** A diff as lines. A long one is shown in parts, so that the window stays responsive. */
export const diffPage = 2000
export function diffLines(text: string) {
  return text.replace(/\n$/, '').split('\n').map(line => ({ line,
    kind: line.startsWith('@@') ? 'hunk' : /^(?:diff --git|index |--- |\+\+\+ |new file|deleted file|old mode|new mode|similarity|Binary)/.test(line) ? 'meta' :
      line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : 'context' }))
}
function DiffText({ text }: { text: string }) {
  const lines = diffLines(text)
  const [shown, show] = useState(diffPage)
  return <div className="diff-text">
    <pre>{lines.slice(0, shown).map(({ line, kind }, index) => <span key={index} data-kind={kind}>{line + '\n'}</span>)}</pre>
    {lines.length > shown && <Button variant="tonal" onClick={() => show(value => value + diffPage)}>
      Показать ещё {Math.min(diffPage, lines.length - shown)} из {lines.length - shown} строк</Button>}
  </div>
}
