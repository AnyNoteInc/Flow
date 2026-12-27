import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { Terminal, type IBufferCell, type IBufferLine } from '@xterm/headless'
import { Button, Menu } from '@flow/design-system'
import { maxTerminals, type ChatState, type TerminalInfo, type TerminalScreen as Printed, type TerminalSize, type WorkingCopyChanges } from '@flow/shared'
import { TerminalAdd, X } from './icons'

type Key = Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'altKey' | 'metaKey' | 'shiftKey'>
const arrows: Record<string, string> = { ArrowUp: 'A', ArrowDown: 'B', ArrowRight: 'C', ArrowLeft: 'D', Home: 'H', End: 'F' }
const tilde: Record<string, number> = { Insert: 2, Delete: 3, PageUp: 5, PageDown: 6, F5: 15, F6: 17, F7: 18, F8: 19, F9: 20, F10: 21, F11: 23, F12: 24 }
const functions: Record<string, string> = { F1: 'P', F2: 'Q', F3: 'R', F4: 'S' }
/**
 * What a key sends to the shell, as xterm would. Letters and other text come through the input event instead, so that a
 * layout, Option combinations and input methods work. Command combinations stay with the app.
 */
export function keyInput(event: Key, applicationCursor = false): string | undefined {
  if (event.metaKey) return undefined
  const modifier = 1 + (event.shiftKey ? 1 : 0) + (event.altKey ? 2 : 0) + (event.ctrlKey ? 4 : 0)
  const arrow = arrows[event.key]
  if (arrow) return modifier > 1 ? '\x1b[1;' + modifier + arrow : (applicationCursor ? '\x1bO' : '\x1b[') + arrow
  const number = tilde[event.key]
  if (number) return '\x1b[' + number + (modifier > 1 ? ';' + modifier : '') + '~'
  const own = functions[event.key]
  if (own) return modifier > 1 ? '\x1b[1;' + modifier + own : '\x1bO' + own
  if (event.key === 'Enter') return event.altKey ? '\x1b\r' : '\r'
  if (event.key === 'Backspace') return event.ctrlKey ? '\x08' : event.altKey ? '\x1b\x7f' : '\x7f'
  if (event.key === 'Tab') return event.shiftKey ? '\x1b[Z' : '\t'
  if (event.key === 'Escape') return '\x1b'
  if (event.ctrlKey && !event.altKey) {
    // By the key's place, so that Ctrl+C stops a command in any layout.
    const letter = /^Key([A-Z])$/.exec(event.code)?.[1]
    if (letter) return String.fromCharCode(letter.charCodeAt(0) - 64)
    const other: Record<string, string> = { ' ': '\x00', '@': '\x00', '[': '\x1b', '\\': '\x1c', ']': '\x1d', '^': '\x1e', '_': '\x1f', '/': '\x1f' }
    return other[event.key]
  }
  return undefined
}

export type Run = { text: string; className?: string; style?: CSSProperties }
const levels = [0, 95, 135, 175, 215, 255]
/** The 256-colour palette past its first 16 colours, which follow the theme. */
export function paletteColor(index: number) {
  if (index >= 232) { const gray = 8 + 10 * (index - 232); return `rgb(${gray}, ${gray}, ${gray})` }
  const value = index - 16
  return `rgb(${levels[Math.floor(value / 36)]}, ${levels[Math.floor(value / 6) % 6]}, ${levels[value % 6]})`
}
type Paint = { className?: string; color?: string }
function paint(cell: IBufferCell, foreground: boolean): Paint {
  if (foreground ? cell.isFgDefault() : cell.isBgDefault()) return {}
  const value = foreground ? cell.getFgColor() : cell.getBgColor()
  if (foreground ? cell.isFgRGB() : cell.isBgRGB()) return { color: '#' + value.toString(16).padStart(6, '0') }
  return value < 16 ? { className: 'c' + value } : { color: paletteColor(value) }
}
/** One line of the screen as runs of text with the same look. The cursor gets a run of its own. */
export function lineRuns(line: IBufferLine | undefined, cols: number, cell: IBufferCell, cursor?: number): Run[] {
  const runs: Run[] = []
  let key = ''
  for (let x = 0; x < cols; x++) {
    const current = line?.getCell(x, cell)
    if (current && current.getWidth() === 0) continue
    const text = current?.getChars() || ' '
    let fg = current ? paint(current, true) : {}
    let bg = current ? paint(current, false) : {}
    const classes: string[] = []
    if (current?.isInverse()) {
      [fg, bg] = [bg, fg]
      if (!fg.className && !fg.color) classes.push('ifg')
      if (!bg.className && !bg.color) classes.push('ibg')
    }
    if (fg.className) classes.push('f' + fg.className)
    if (bg.className) classes.push('b' + bg.className)
    if (current?.isBold()) classes.push('bold')
    if (current?.isDim()) classes.push('dim')
    if (current?.isItalic()) classes.push('italic')
    if (current?.isUnderline()) classes.push('underline')
    if (current?.isStrikethrough()) classes.push('strike')
    if (current?.isInvisible()) classes.push('invisible')
    if (x === cursor) classes.push('cursor')
    const className = classes.join(' ') || undefined
    const style = fg.color || bg.color ? { ...(fg.color && { color: fg.color }), ...(bg.color && { backgroundColor: bg.color }) } : undefined
    const next = (className ?? '') + '|' + (fg.color ?? '') + '|' + (bg.color ?? '')
    const last = runs.at(-1)
    if (last && next === key && x !== cursor && !last.className?.includes('cursor')) last.text += text
    else runs.push({ text, ...(className && { className }), ...(style && { style }) })
    key = next
  }
  return runs
}

/** The open terminals, one chosen, and what opens another. */
export function TerminalTabs({ list, active, choose, close, name, add }: {
  list: readonly TerminalInfo[]; active?: string; choose: (id: string) => void; close: (id: string) => void; name: (item: TerminalInfo) => string; add?: ReactNode
}) {
  return <div className="terminal-bar">
    <div className="terminal-tabs" role="list" aria-label="Терминалы">
      {list.map((item, index) => <span key={item.id} role="listitem" data-active={item.id === active || undefined}>
        <button type="button" aria-pressed={item.id === active} onClick={() => choose(item.id)} title={name(item)}>
          {index + 1}. {name(item)}{item.ended ? ' · завершён' : ''}</button>
        <Button variant="icon" aria-label={'Закрыть терминал ' + (index + 1)} title="Закрыть терминал" onClick={() => close(item.id)}><X size={16} /></Button>
      </span>)}
    </div>
    {add}
  </div>
}

const limitHint = 'Открыто четыре терминала. Закройте один, чтобы открыть новый.'
/** The «Терминал» tab: the person's shells in the working copies of the session. */
export function Terminals({ state }: { state: ChatState }) {
  const { threadId, generation } = state
  const [copies, setCopies] = useState<WorkingCopyChanges[]>()
  const [list, setList] = useState<TerminalInfo[]>([])
  const [active, setActive] = useState<string>()
  const [error, setError] = useState('')
  const links = state.messages.length
  useEffect(() => {
    let live = true
    window.flow?.chat.changes({ threadId, generation }).then(next => { if (live) setCopies(next) }, () => { if (live) setCopies([]) })
    window.flow?.terminal.list({ threadId, generation }).then(next => {
      if (!live) return
      setList(next)
      setActive(value => next.some(item => item.id === value) ? value : next.at(-1)?.id)
    }, () => {})
    return () => { live = false }
  }, [threadId, generation, links])
  useEffect(() => window.flow?.on('terminal.exit', ({ id, code }) =>
    setList(items => items.map(item => item.id === id ? { ...item, ended: { code } } : item))), [])
  // The core's reason does not cross IPC (every refusal arrives as INTERNAL_ERROR), so the limit is counted here.
  const full = (items: TerminalInfo[]) => items.filter(item => !item.ended).length >= maxTerminals
  async function start(copy: string) {
    setError('')
    if (full(list)) {
      // A terminal may have ended without its event reaching this list: the core's list decides.
      const now = await window.flow?.terminal.list({ threadId, generation }).catch(() => undefined)
      if (now) setList(now)
      if (!now || full(now)) return setError(limitHint)
    }
    try {
      const info = await window.flow!.terminal.open({ threadId, generation, copy, size: { cols: 80, rows: 24 } })
      setList(items => [...items, info])
      setActive(info.id)
    } catch {
      // The list may be behind the core's: it is read again to tell the limit from another refusal.
      const now = await window.flow?.terminal.list({ threadId, generation }).catch(() => undefined)
      if (now) setList(now)
      setError(now && full(now) ? limitHint : 'Не удалось открыть терминал.')
    }
  }
  async function close(id: string) {
    await window.flow?.terminal.close({ id }).catch(() => {})
    setList(items => {
      const rest = items.filter(item => item.id !== id)
      setActive(value => value === id ? rest.at(-1)?.id : value)
      return rest
    })
  }
  const attach = useCallback((id: string) => window.flow!.terminal.attach({ threadId, generation, id }), [threadId, generation])
  const shown = list.find(item => item.id === active)
  const add = copies?.length === 1 ? <Button variant="icon" aria-label={'Новый терминал в «' + copies[0]!.title + '»'} title="Новый терминал"
    onClick={() => void start(copies[0]!.id)}><TerminalAdd size={20} /></Button> : copies?.length ?
    <Menu label="Новый терминал" icon={<TerminalAdd size={20} />} actions={copies.map(copy => ({ label: copy.title, onSelect: () => void start(copy.id) }))} /> : null
  return <div className="terminals">
    <TerminalTabs list={list} active={active} choose={setActive} close={id => void close(id)} name={item => item.title} add={add} />
    {error && <p role="alert">{error}</p>}
    {copies && !copies.length && !list.length && <p className="changes-empty">
      Терминал открывается в рабочей копии сессии. Здесь появятся рабочие копии прогонов, на которые ссылается сессия.</p>}
    {copies?.length && !list.length ? <p className="changes-empty">Откройте терминал кнопкой справа. Команды выполняются с вашими правами, агент их не видит.
      Файлы рабочей копии писал агент: всё, что из них запускается, тоже получает ваши права.</p> : null}
    {shown && <TerminalScreen key={shown.id} info={shown} attach={attach} />}
  </div>
}

const scrollback = 3000
/** One shell: the screen drawn from the emulator and the keys sent to the core. `attach`: what it printed so far. */
export function TerminalScreen({ info, attach }: { info: TerminalInfo; attach: (id: string) => Promise<Printed> }) {
  const [, redraw] = useState(0)
  const [focused, setFocused] = useState(false)
  const term = useRef<Terminal>(null)
  const screen = useRef<HTMLDivElement>(null)
  const measure = useRef<HTMLSpanElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const size = useRef<TerminalSize>({ cols: 80, rows: 24 })
  const composing = useRef(false)
  // Typing keeps its order; a long paste goes in pieces the core accepts.
  const queue = useRef(Promise.resolve())
  const { id } = info
  if (!term.current) term.current = new Terminal({ cols: 80, rows: 24, scrollback, allowProposedApi: true })
  useEffect(() => {
    const emulator = term.current!
    let frame = 0
    const schedule = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; redraw(value => value + 1) }) }
    const parsed = emulator.onWriteParsed(schedule)
    const scrolled = emulator.onScroll(schedule)
    // Answers of the emulator itself, such as where the cursor is, go back to the shell.
    const replies = emulator.onData(data => { void window.flow?.terminal.input({ id, data }).catch(() => {}) })
    let seen = -1
    const early: { data: string; end: number }[] = []
    const off = window.flow?.on('terminal.output', event => {
      if (event.id !== id) return
      // Until the screen so far arrives; what overflows is in that screen anyway, up to its last half megabyte.
      if (seen < 0) { early.push(event); if (early.length > 2000) early.shift() }
      else if (event.end > seen) { seen = event.end; emulator.write(event.data) }
    })
    let live = true
    void attach(id).then(({ data, end }) => {
      if (!live) return
      emulator.write(data)
      seen = end
      for (const event of early) if (event.end > seen) { seen = event.end; emulator.write(event.data) }
      early.length = 0
    }, () => {})
    input.current?.focus()
    return () => {
      live = false
      off?.()
      parsed.dispose(); scrolled.dispose(); replies.dispose()
      cancelAnimationFrame(frame)
    }
  }, [id, attach])
  useEffect(() => () => { term.current?.dispose() }, [])
  // The panel decides the size: as many cells as fit, sent to the PTY once the person stops resizing.
  useLayoutEffect(() => {
    const element = screen.current
    if (!element) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const fit = () => {
      const cell = measure.current?.getBoundingClientRect()
      if (!cell?.width || !cell.height) return
      const cols = Math.max(2, Math.min(500, Math.floor((element.clientWidth - 16) / (cell.width / 10))))
      const rows = Math.max(2, Math.min(300, Math.floor((element.clientHeight - 8) / cell.height)))
      if (cols === size.current.cols && rows === size.current.rows) return
      size.current = { cols, rows }
      term.current!.resize(cols, rows)
      redraw(value => value + 1)
      clearTimeout(timer)
      timer = setTimeout(() => { void window.flow?.terminal.resize({ id, size: { cols, rows } }).catch(() => {}) }, 120)
    }
    const observer = new ResizeObserver(fit)
    observer.observe(element)
    fit()
    return () => { observer.disconnect(); clearTimeout(timer) }
  }, [id])
  function send(data: string) {
    if (!data || info.ended) return
    term.current!.scrollToBottom()
    for (let start = 0; start < data.length;) {
      let end = Math.min(data.length, start + 32_768)
      if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1]!)) end--
      const part = data.slice(start, end)
      queue.current = queue.current.then(() => window.flow?.terminal.input({ id, data: part })).catch(() => {})
      start = end
    }
  }
  function keys(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || composing.current) return
    // Shift+Escape leaves the terminal, since Tab and Escape belong to the shell.
    if (event.key === 'Escape' && event.shiftKey) { event.preventDefault(); input.current?.blur(); screen.current?.focus(); return }
    if (event.shiftKey && (event.key === 'PageUp' || event.key === 'PageDown')) {
      event.preventDefault()
      term.current!.scrollLines((event.key === 'PageUp' ? -1 : 1) * (size.current.rows - 1))
      return
    }
    const data = keyInput(event, term.current!.modes.applicationCursorKeysMode)
    if (data === undefined) return
    event.preventDefault()
    send(data)
  }
  function paste(text: string) {
    const clean = text.replace(/\r?\n/g, '\r')
    send(term.current!.modes.bracketedPasteMode ? '\x1b[200~' + clean.split('\x1b[200~').join('').split('\x1b[201~').join('') + '\x1b[201~' : clean)
  }
  const emulator = term.current
  const buffer = emulator.buffer.active
  const cell = buffer.getNullCell()
  const bottom = buffer.viewportY === buffer.baseY
  const lines = Array.from({ length: emulator.rows }, (_, row) =>
    lineRuns(buffer.getLine(buffer.viewportY + row), emulator.cols, cell, focused && bottom && row === buffer.cursorY ? buffer.cursorX : undefined))
  return <div className="terminal" data-ended={info.ended ? true : undefined}>
    <div className="terminal-screen" ref={screen} tabIndex={-1} role="group" aria-roledescription="терминал"
      aria-label={'Терминал: ' + info.title} onMouseUp={() => { if (!getSelection()?.toString()) input.current?.focus() }}
      onWheel={event => { const lines = Math.trunc(event.deltaY / 20) || Math.sign(event.deltaY); emulator.scrollLines(lines) }}
      onKeyDown={event => { if (event.target === screen.current && !event.metaKey && event.key.length === 1) input.current?.focus() }}>
      <span className="terminal-measure" ref={measure} aria-hidden>WWWWWWWWWW</span>
      <pre>{lines.map((runs, row) => <div key={row}>{runs.map((run, index) =>
        <span key={index} className={run.className} style={run.style}>{run.text}</span>)}</div>)}</pre>
      <textarea ref={input} className="terminal-input" aria-label="Ввод в терминал" autoCapitalize="off" autoComplete="off" autoCorrect="off"
        spellCheck={false} onKeyDown={keys} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
        onCompositionStart={() => { composing.current = true }}
        onCompositionEnd={event => { composing.current = false; send(event.data); event.currentTarget.value = '' }}
        onInput={event => {
          const native = event.nativeEvent as InputEvent
          if (composing.current || native.isComposing) return
          send(native.data ?? event.currentTarget.value)
          event.currentTarget.value = ''
        }}
        onPaste={event => { event.preventDefault(); paste(event.clipboardData.getData('text/plain')) }} />
    </div>
    <p className="terminal-hint">{info.ended ? (info.run ? 'Команда' : 'Оболочка') + ' завершилась' + (info.ended.code !== null ? ' с кодом ' + info.ended.code : '') + '.' :
      'Shift+Esc — выйти из терминала. Shift+PageUp — прокрутить назад.'}</p>
  </div>
}
