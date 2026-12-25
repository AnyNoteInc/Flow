import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { Button, Field } from '@flow/design-system'
import type { BrowserAccount, BrowserLogin, BrowserNotice, BrowserRefusal, BrowserSiteRule, BrowserState, BrowserTab, ChatState } from '@flow/shared'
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
  site: 'Вкладку ведёт агент, а этот сайт ему не разрешён. Чтобы перейти самому, введите адрес в строке.',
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

/** What the person says when they signed in where the agent asked. */
export const signedIn = 'Я выполнил вход. Продолжай.'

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

export function BrowserPanel({ chat }: { chat?: ChatState }) {
  const [state, setState] = useState<BrowserState>()
  const [address, setAddress] = useState('')
  const [editing, setEditing] = useState(false)
  const [refused, setRefused] = useState<BrowserRefusal | null>(null)
  const [failed, setFailed] = useState(false)
  const [resuming, setResuming] = useState(false)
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
  /** The person signed in where the agent asked: the agent goes on in the chat, with a message of the person's own. */
  async function resume(item: BrowserTab) {
    const api = window.flow
    if (!api || resuming) return
    setResuming(true)
    try {
      await api.browser.resume({ id: item.id })
      // A process's tab: its step goes on by itself (S7-09).
      if (!item.run && chat && !chat.busy) await api.chat.send({ threadId: chat.threadId, generation: chat.generation, requestId: crypto.randomUUID(),
        text: signedIn })
    } catch { setFailed(true) } finally { setResuming(false) }
  }
  function newTab() {
    setRefused(null)
    setEditing(true)
    setAddress('')
    fresh.current = true
    field.current?.focus()
  }

  const [switching, setSwitching] = useState(false)
  async function allow(enabled: boolean) {
    const api = window.flow
    if (!api || !chat || switching) return
    setSwitching(true)
    try { await api.chat.browser({ threadId: chat.threadId, generation: chat.generation, enabled }) } catch { setFailed(true) }
    finally { setSwitching(false) }
  }
  const count = state?.tabs.length ?? 0
  return <div className="browser">
    {chat?.route?.kind === 'personal' && <label className="browser-allow">
      <input className="flow-switch" type="checkbox" role="switch" aria-label="Агент работает в браузере" checked={!!chat.browser}
        disabled={switching || chat.busy || chat.mcp} onChange={event => void allow(event.target.checked)} />
      <span>Агент работает в браузере<small>{chat.mcp ? 'В этой сессии агент читает данные через MCP. Для работы в браузере начните новую.' :
        chat.browser ? 'Сообщения этой сессии не запоминаются: страницы сайтов — внешний источник.' :
        'Включите, чтобы агент читал страницы разрешённых сайтов и заполнял поля.'}</small></span>
    </label>}
    {count > 0 && <div className="terminal-bar browser-tabs">
      <div className="terminal-tabs" role="list" aria-label="Вкладки браузера">
        {state!.tabs.map(item => <span key={item.id} role="listitem" data-active={item.id === state!.active || undefined}>
          <button type="button" aria-pressed={item.id === state!.active} title={item.url}
            onClick={() => void window.flow?.browser.select({ id: item.id }).catch(() => setFailed(true))}>{tabLabel(item)}
            {item.run ? <small className="browser-agent" title={'Вкладка процесса «' + item.run.name + '»'}>процесс</small> :
              item.agent && <small className="browser-agent" title="Вкладку ведёт агент">агент</small>}</button>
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
    {tab?.run && tab.waiting !== 'signin' && <p className="browser-notice">Вкладка процесса «{tab.run.name}». Форму агент отправит только после вашего решения во «Входящих».</p>}
    {tab?.waiting === 'signin' && <div className="browser-waiting" role="status">
      <p>{tab.run ? 'Процесс «' + tab.run.name + '» ждёт, пока вы войдёте на сайт в этой вкладке. Пароль агент не видит.' :
        'Агент ждёт, пока вы войдёте на сайт в этой вкладке. Пароль агент не видит.'}</p>
      <Button variant="primary" disabled={resuming} onClick={() => void resume(tab)}>Готово, продолжить</Button>
    </div>}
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

/** The sites the person allowed or forbade the agent (S7-08). */
export function BrowserSites() {
  const [list, setList] = useState<BrowserSiteRule[]>()
  const [failed, setFailed] = useState(false)
  const [site, setSite] = useState('')
  async function load() {
    try { setList(await window.flow!.browser.sites()); setFailed(false) } catch { setFailed(true) }
  }
  useEffect(() => { void load() }, [])
  async function change(key: string, policy: 'allow' | 'deny' | null) {
    try { await window.flow!.browser.setSite({ site: key, policy }); setSite('') } catch { setFailed(true) }
    await load()
  }
  return <section className="browser-logins" aria-label="Сайты агента">
    <h3>Сайты, где действует агент</h3>
    <p className="changes-empty">Агент читает и заполняет страницы только разрешённых сайтов. О новом сайте он спрашивает во «Входящих». Отправка формы всегда ждёт вашего решения.</p>
    {failed && <p role="alert">Не удалось сохранить. Сайт — имя по https, например mail.example.com, или адрес этого компьютера с портом, например http://127.0.0.1:8080.</p>}
    {list && !list.length && <p className="changes-empty">Разрешённых сайтов нет.</p>}
    {list && list.length > 0 && <ul>
      {list.map(item => <li key={item.site}>
        <span>{item.site}<small>{item.policy === 'allow' ? 'разрешён' : 'запрещён'}</small></span>
        <Button variant="text" onClick={() => void change(item.site, item.policy === 'allow' ? 'deny' : 'allow')}>{item.policy === 'allow' ? 'Запретить' : 'Разрешить'}</Button>
        <Button variant="icon" aria-label={'Убрать правило для ' + item.site} title="Убрать правило" onClick={() => void change(item.site, null)}><Trash2 size={20} /></Button>
      </li>)}
    </ul>}
    <form className="browser-site-form" onSubmit={event => { event.preventDefault(); if (site.trim()) void change(site.trim().toLowerCase(), 'allow') }}>
      <Field aria-label="Сайт для агента" placeholder="mail.example.com" value={site} onChange={event => setSite(event.target.value)} spellCheck={false} autoComplete="off" maxLength={253} />
      <Button variant="text" type="submit" disabled={!site.trim()}>Разрешить сайт</Button>
    </form>
  </section>
}

/** Service accounts the core signs in with for the agent; the password goes to the keychain (S7-08). */
export function BrowserAccounts() {
  const [list, setList] = useState<BrowserAccount[]>()
  const [failed, setFailed] = useState(false)
  const [draft, setDraft] = useState({ site: '', username: '', password: '' })
  async function load() {
    try { setList(await window.flow!.browser.accounts()); setFailed(false) } catch { setFailed(true) }
  }
  useEffect(() => { void load() }, [])
  async function save() {
    const { site, username, password } = draft
    try {
      await window.flow!.browser.setAccount({ site: site.trim().toLowerCase(), account: { username: username.trim(), password } })
      setDraft({ site: '', username: '', password: '' })
    } catch { setFailed(true) }
    await load()
  }
  async function remove(site: string) {
    try { await window.flow!.browser.setAccount({ site, account: null }) } catch { setFailed(true) }
    await load()
  }
  return <section className="browser-logins" aria-label="Служебные учётные записи">
    <h3>Служебные учётные записи</h3>
    <p className="changes-empty">С ними агент входит на разрешённый сайт сам. Пароль хранится в связке ключей системы, агент его не видит.</p>
    {failed && <p role="alert">Не удалось сохранить учётную запись.</p>}
    {list && !list.length && <p className="changes-empty">Служебных учётных записей нет.</p>}
    {list && list.length > 0 && <ul>
      {list.map(item => <li key={item.site}>
        <span>{item.site}<small>{item.username}</small></span>
        <Button variant="icon" aria-label={'Удалить учётную запись для ' + item.site} title="Удалить учётную запись" onClick={() => void remove(item.site)}><Trash2 size={20} /></Button>
      </li>)}
    </ul>}
    <form className="browser-site-form" onSubmit={event => { event.preventDefault(); void save() }}>
      <Field aria-label="Сайт учётной записи" placeholder="mail.example.com" value={draft.site} onChange={event => setDraft({ ...draft, site: event.target.value })} spellCheck={false} autoComplete="off" maxLength={253} />
      <Field aria-label="Имя для входа" placeholder="Имя для входа" value={draft.username} onChange={event => setDraft({ ...draft, username: event.target.value })} spellCheck={false} autoComplete="off" maxLength={200} />
      <Field aria-label="Пароль" type="password" placeholder="Пароль" value={draft.password} onChange={event => setDraft({ ...draft, password: event.target.value })} autoComplete="new-password" maxLength={1000} />
      <Button variant="text" type="submit" disabled={!draft.site.trim() || !draft.username.trim() || !draft.password}>Сохранить</Button>
    </form>
  </section>
}
