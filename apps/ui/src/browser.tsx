import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { Button, Field } from '@flow/design-system'
import type { BrowserLogin, BrowserNotice, BrowserRefusal, BrowserState, BrowserTab } from '@flow/shared'
import { Add, ArrowBack, ArrowForward, RefreshCw, Trash2, X } from './icons'

// S7-07: the browser built into the window. The page itself is drawn by the core on top of this panel,
// in the place the panel gives it; the panel draws the tabs, the address and the notices around it.

const notices: Record<BrowserNotice, string> = {
  blocked: 'Адрес не открыт. Открываются сайты по https: и адреса этого компьютера, которые вы ввели сами.',
  external: 'Ссылка ведёт в другую программу. Встроенный браузер другие программы не запускает.',
  download: 'Сайт хотел сохранить файл. Загрузки во встроенном браузере выключены.',
  failed: 'Страница не открылась',
  crashed: 'Страница перестала отвечать. Обновите её.',
  full: 'Сайт открыл новое окно, но все восемь вкладок заняты.',
  popups: 'Сайт открыл новое окно, но у страницы уже три открытые ею вкладки. Закройте одну из них.',
}
const refusals: Record<BrowserRefusal, string> = {
  address: 'Введите адрес сайта, например example.com.',
  scheme: 'Открываются сайты по https: и адреса этого компьютера, например http://127.0.0.1:8080.',
  credentials: 'Уберите имя и пароль из адреса: войдите на самой странице.',
  full: 'Открыто восемь вкладок. Закройте одну, чтобы открыть новую.',
}

export function tabLabel(tab: BrowserTab) {
  if (tab.title.trim()) return tab.title.trim()
  try { return new URL(tab.url).host || 'Новая вкладка' } catch { return 'Новая вкладка' }
}
export function noticeText(tab: BrowserTab) {
  return tab.notice === 'failed' ? notices.failed + (tab.detail ? ': ' + tab.detail + '.' : '.') : tab.notice ? notices[tab.notice] : ''
}

/** This load of the interface. After a reload the core ignores what the previous one still asks. */
const page = crypto.randomUUID()

const covers = '[role=dialog],[role=alertdialog],[role=menu],[role=listbox],[role=tooltip],dialog[open],[popover]:popover-open'
/** Is a list, menu or dialog of the interface over this place? The page would be drawn on top of it. */
export function covered(host: Element, rect: DOMRect, root: ParentNode = document) {
  for (const node of root.querySelectorAll(covers)) {
    if (node.contains(host)) continue
    // A modal window covers the whole interface with its backdrop.
    if (node.matches(':modal, [aria-modal=true]')) return true
    const other = node.getBoundingClientRect()
    if (other.width > 0 && other.height > 0 && other.left < rect.right && other.right > rect.left && other.top < rect.bottom && other.bottom > rect.top)
      return true
  }
  return false
}

/** Tell the core where to draw the page, and to hide it while something of the interface lies over it. */
function usePlacement(host: RefObject<HTMLDivElement | null>, shown: boolean) {
  const [hidden, setHidden] = useState(false)
  useLayoutEffect(() => {
    const element = host.current
    const api = window.flow
    if (!api) return
    if (!shown || !element) { void api.browser.place({ page, bounds: null }).catch(() => {}); return }
    let frame = 0
    let last = ''
    const send = () => {
      frame = 0
      const rect = element.getBoundingClientRect()
      const cover = covered(element, rect)
      setHidden(cover)
      const next = cover || rect.width < 1 || rect.height < 1 ? null :
        { x: Math.max(0, Math.round(rect.left)), y: Math.max(0, Math.round(rect.top)), width: Math.round(rect.width), height: Math.round(rect.height) }
      const key = JSON.stringify(next)
      if (key === last) return
      last = key
      void api.browser.place({ page, bounds: next }).catch(() => {})
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(send) }
    const resize = new ResizeObserver(schedule)
    resize.observe(element)
    resize.observe(document.documentElement)
    const changes = new MutationObserver(schedule)
    changes.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'hidden', 'data-open', 'data-panel', 'data-list'] })
    window.addEventListener('resize', schedule)
    // A scrolled ancestor moves the panel without resizing it.
    window.addEventListener('scroll', schedule, true)
    schedule()
    return () => {
      cancelAnimationFrame(frame)
      resize.disconnect()
      changes.disconnect()
      window.removeEventListener('resize', schedule)
      window.removeEventListener('scroll', schedule, true)
      void api.browser.place({ page, bounds: null }).catch(() => {})
    }
  }, [host, shown])
  return hidden
}

export function BrowserPanel() {
  const [state, setState] = useState<BrowserState>()
  const [address, setAddress] = useState('')
  const [editing, setEditing] = useState(false)
  const [refused, setRefused] = useState<BrowserRefusal | null>(null)
  const [failed, setFailed] = useState(false)
  const host = useRef<HTMLDivElement>(null)
  const field = useRef<HTMLInputElement>(null)
  /** The address goes to a new tab rather than the open one. */
  const fresh = useRef(false)
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let live = true
    api.browser.state().then(next => { if (live) setState(next) }, () => { if (live) setFailed(true) })
    const off = api.on('browser.changed', next => { if (live) { setState(next); setFailed(false) } })
    return () => { live = false; off() }
  }, [])
  const tab = state?.tabs.find(item => item.id === state.active)
  useEffect(() => { if (!editing) setAddress(tab?.url && tab.url !== 'about:blank' ? tab.url : '') }, [tab?.url, editing])
  const hidden = usePlacement(host, !!tab)

  async function go(input: string, newTab: boolean) {
    const api = window.flow
    if (!api || !input.trim()) return
    setRefused(null)
    try {
      const { refused } = tab && !newTab ? await api.browser.navigate({ id: tab.id, address: input.slice(0, 2048) }) :
        await api.browser.open({ address: input.slice(0, 2048) })
      setRefused(refused)
      setFailed(false)
      if (!refused) { fresh.current = false; setEditing(false); field.current?.blur() }
    } catch { setFailed(true) }
  }
  function act(action: 'back' | 'forward' | 'reload' | 'stop') {
    if (tab) void window.flow?.browser.go({ id: tab.id, action }).catch(() => setFailed(true))
  }
  function newTab() {
    setRefused(null)
    setEditing(true)
    setAddress('')
    fresh.current = true
    field.current?.focus()
  }

  const count = state?.tabs.length ?? 0
  return <div className="browser">
    {count > 0 && <div className="terminal-bar browser-tabs">
      <div className="terminal-tabs" role="list" aria-label="Вкладки браузера">
        {state!.tabs.map(item => <span key={item.id} role="listitem" data-active={item.id === state!.active || undefined}>
          <button type="button" aria-pressed={item.id === state!.active} title={item.url}
            onClick={() => void window.flow?.browser.select({ id: item.id }).catch(() => setFailed(true))}>{tabLabel(item)}</button>
          <Button variant="icon" aria-label={'Закрыть вкладку «' + tabLabel(item) + '»'} title="Закрыть вкладку"
            onClick={() => void window.flow?.browser.close({ id: item.id }).catch(() => setFailed(true))}><X size={16} /></Button>
        </span>)}
      </div>
      <Button variant="icon" aria-label="Новая вкладка" title="Новая вкладка" disabled={count >= 8} onClick={newTab}><Add size={20} /></Button>
    </div>}
    <form className="browser-bar" onSubmit={event => { event.preventDefault(); void go(address, fresh.current || !tab) }}>
      <Button variant="icon" type="button" aria-label="Назад" title="Назад" disabled={!tab?.back} onClick={() => act('back')}><ArrowBack size={20} /></Button>
      <Button variant="icon" type="button" aria-label="Вперёд" title="Вперёд" disabled={!tab?.forward} onClick={() => act('forward')}><ArrowForward size={20} /></Button>
      {tab?.loading ? <Button variant="icon" type="button" aria-label="Остановить" title="Остановить" onClick={() => act('stop')}><X size={20} /></Button> :
        <Button variant="icon" type="button" aria-label="Обновить страницу" title="Обновить страницу" disabled={!tab} onClick={() => act('reload')}><RefreshCw size={20} /></Button>}
      <Field ref={field} aria-label="Адрес" placeholder="Адрес сайта" value={address} spellCheck={false} autoComplete="off" maxLength={2048}
        onFocus={event => { setEditing(true); event.currentTarget.select() }}
        onBlur={() => { if (!refused) { setEditing(false); fresh.current = false } }}
        onChange={event => { setAddress(event.target.value); setRefused(null) }}
        onKeyDown={event => {
          if (event.key !== 'Escape' || !editing) return
          event.preventDefault()
          setRefused(null)
          setEditing(false)
          fresh.current = false
          setAddress(tab?.url ?? '')
          event.currentTarget.blur()
        }} />
    </form>
    {refused && <p role="alert">{refusals[refused]}</p>}
    {failed && <p role="alert">Браузер не ответил. Попробуйте ещё раз.</p>}
    {tab?.notice && <p role="status" className="browser-notice">{noticeText(tab)}</p>}
    {tab ? <div className="browser-page" ref={host} aria-label={'Страница «' + tabLabel(tab) + '»'} role="region">
      {hidden && <p>Страница скрыта, пока поверх неё открыто окно или список.</p>}
    </div> : state && <p className="changes-empty">Откройте сайт: адрес по https: или адрес на этом компьютере, который вы вводите сами.
      Профиль браузера отдельный: вход на сайтах сохраняется в «Потоке», а не в вашем обычном браузере.
      Камера, микрофон, уведомления, загрузки и ссылки на другие программы выключены.</p>}
  </div>
}

/** The sites that keep a sign-in in the built-in browser, and a way to forget it. */
export function BrowserLogins() {
  const [list, setList] = useState<BrowserLogin[]>()
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  async function load() {
    try { setList(await window.flow!.browser.logins()); setFailed(false) } catch { setFailed(true) }
  }
  useEffect(() => { void load() }, [])
  const [refusedForget, setRefusedForget] = useState(false)
  async function forget(site: string | null) {
    setBusy(true)
    let ok = true
    try { await window.flow!.browser.forget({ site }) } catch { ok = false }
    await load()
    setRefusedForget(!ok)
    setBusy(false)
  }
  return <section className="browser-logins" aria-label="Сохранённые входы">
    <h3>Сохранённые входы встроенного браузера</h3>
    <p className="changes-empty">Сайты, которые хранят файлы cookie в профиле «Потока». Удаление выходит из сайта на этом компьютере.</p>
    {failed && <p role="alert">Не удалось прочитать профиль браузера.</p>}
    {refusedForget && <p role="alert">Не удалось удалить вход. Попробуйте ещё раз.</p>}
    {list && !list.length && <p className="changes-empty">Сохранённых входов нет.</p>}
    {list && list.length > 0 && <ul>
      {list.map(item => <li key={item.site}>
        <span>{item.site}<small>{'cookie: ' + item.cookies}</small></span>
        <Button variant="icon" aria-label={'Удалить вход на ' + item.site} title="Удалить вход" disabled={busy}
          onClick={() => void forget(item.site)}><Trash2 size={20} /></Button>
      </li>)}
    </ul>}
    {list && <Button variant="text" disabled={busy} onClick={() => void forget(null)}>Очистить профиль браузера</Button>}
  </section>
}
