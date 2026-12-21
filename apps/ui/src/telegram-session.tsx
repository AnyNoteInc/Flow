import { useEffect, useRef, useState } from 'react'
import { Button, Field } from '@flow/design-system'
import {
  telegramAnswer, type ChannelFailure, type CompanyConnectionView, type TelegramChat, type TelegramConnection, type TelegramLogin,
} from '@flow/shared'

type Refusal = NonNullable<Extract<TelegramLogin, { step: 'phone' }>['error']>
const refusals: Record<Refusal, string> = {
  phone: 'Telegram не знает такого номера.', code: 'Неверный код.', expired: 'Код устарел. Начните вход заново.',
  password: 'Неверный пароль.', flood: 'Слишком много попыток.', failed: 'Telegram не принял ответ. Попробуйте ещё раз.',
}
const stops: Partial<Record<ChannelFailure, string>> = {
  keychain: 'Хранилище ключей macOS недоступно. Без него «Поток» не открывает сессию Telegram.',
  credentials: 'Не удалось начать вход. Проверьте api_id и api_hash: они выдаются на my.telegram.org.',
  unreachable: 'Telegram недоступен. Проверьте сеть.', signin: 'Сначала войдите в Telegram.',
}
const via = { app: 'Код пришёл в приложение Telegram.', sms: 'Код пришёл в SMS.', call: 'Код продиктуют по телефону.', other: 'Telegram отправил код.' }
const unsupported = {
  registration: 'У этого номера нет аккаунта Telegram.', email: 'Telegram просит подтвердить почту. Сделайте это в приложении Telegram и начните вход заново.',
  'other-device': 'Telegram ждёт подтверждения на другом устройстве. «Поток» такой вход не поддерживает.',
  other: 'Telegram остановил вход. Начните его заново.',
}

/** S6-17.5b: signing in to Telegram and choosing the chats «Поток» reads. */
export function TelegramSessionPanel({ view, saved, close }: {
  view: CompanyConnectionView & { connection: TelegramConnection }; saved: (message: string) => void; close: () => void
}) {
  const { name } = view.connection
  const telegram = window.flow!.company.telegram
  const [login, setLogin] = useState<TelegramLogin>()
  const [chats, setChats] = useState<TelegramChat[]>()
  const [chosen, choose] = useState<string[]>(view.connection.chats)
  const [value, type] = useState('')
  const [busy, setBusy] = useState(true)
  const [message, setMessage] = useState('')
  const [leaving, setLeaving] = useState(false)
  const active = useRef(true)

  async function run(work: () => Promise<void>) {
    setBusy(true); setMessage('')
    try { await work() } catch { if (active.current) setMessage('Не удалось связаться с процессом Telegram.') }
    finally { if (active.current) setBusy(false) }
  }
  async function show(request: ReturnType<typeof telegram.session>) {
    const result = await request
    if (!active.current) return
    if (!result.ok) { setLogin(undefined); setMessage(stops[result.reason] ?? 'Вход в Telegram сейчас недоступен.'); return }
    setLogin(result.login)
    type('')
    if (result.login.step !== 'ready') return
    const list = await telegram.chats(name)
    if (!active.current) return
    if (list.ok) setChats(list.chats)
    else setMessage(stops[list.reason] ?? 'Не удалось получить список чатов.')
  }
  useEffect(() => {
    active.current = true
    void run(() => show(telegram.session(name)))
    return () => { active.current = false }
    // The panel is opened for one connection and unmounted with it.
  }, [name])
  // TDLib is still opening its database or closing a session: ask again.
  useEffect(() => {
    if (busy || !login || login.step !== 'starting' && login.step !== 'closing' && login.step !== 'closed') return
    const timer = setTimeout(() => void run(() => show(telegram.session(name))), 2000)
    return () => clearTimeout(timer)
  }, [busy, login])

  const step = login?.step
  function submit() {
    const text = value.trim()
    const input = step === 'phone' ? { step, phone: text.replace(/[\s()-]/g, '') } : step === 'code' ? { step, code: text } :
      { step: 'password' as const, password: value }
    const answer = telegramAnswer.safeParse(input)
    if (!answer.success) {
      setMessage(step === 'phone' ? 'Введите номер в международном формате, например +7 900 000-00-00.' : 'Введите ответ целиком.')
      return
    }
    void run(() => show(telegram.answer({ name, answer: answer.data })))
  }
  const leave = (restart: boolean) => run(async () => {
    const { remote } = await telegram.logOut(name)
    if (!active.current) return
    if (restart) return show(telegram.session(name))
    saved(remote ? 'Вы вышли из Telegram. Сессия и ключ удалены с этого Mac.' :
      'Сессия удалена с этого Mac, но Telegram не подтвердил выход. Завершите её в Telegram: «Настройки» → «Устройства».')
  })
  const save = () => run(async () => {
    const names = { ...view.connection.titles, ...Object.fromEntries(chats?.map(chat => [chat.id, chat.title]) ?? []) }
    const titles = Object.fromEntries(chosen.flatMap(id => names[id] ? [[id, names[id]]] : []))
    const result = await window.flow!.company.connections.save({ connection: { ...view.connection, chats: chosen, titles }, expected: view.revision, secrets: {} })
    if (!active.current) return
    if (result.ok) saved(chosen.length ? 'Чаты сохранены. Включите канал Telegram ниже, чтобы «Поток» начал их читать.' : 'Чаты сохранены. «Поток» не читает ни одного.')
    else setMessage('Подключение изменили, пока открыто это окно. Откройте его заново.')
  })
  const note = login && 'error' in login && login.error ? refusals[login.error] + ('retryAt' in login && login.retryAt ?
    ' Повторите после ' + new Date(login.retryAt).toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' }) + '.' : '') : ''
  const missing = chats ? chosen.filter(id => !chats.some(chat => chat.id === id)) : []
  return <div className="preference-note" role="group" aria-label={'Вход в Telegram ' + name}>
    <h4>Вход в Telegram</h4>
    {(message || note) && <p role="alert">{message || note}</p>}
    {!login && busy && <p role="status">Открываем Telegram…</p>}
    {login && (step === 'starting' || step === 'closing' || step === 'closed') && <p role="status">Telegram готовит вход…</p>}
    {login?.step === 'unsupported' && <p>{unsupported[login.reason]}</p>}
    {(step === 'phone' || step === 'code' || step === 'password') && <form className="telegram-step" onSubmit={event => { event.preventDefault(); if (!busy) submit() }}>
      <fieldset className="repo-fields" disabled={busy}>
        {step === 'phone' && <label>Номер телефона<Field aria-label="Номер телефона" type="tel" autoComplete="off" value={value} maxLength={32}
          placeholder="+7 900 000-00-00" onChange={event => type(event.target.value)} /></label>}
        {step === 'code' && <label>Код<Field aria-label="Код" inputMode="numeric" autoComplete="one-time-code" value={value} maxLength={64}
          onChange={event => type(event.target.value)} /></label>}
        {step === 'password' && <label>Пароль двухэтапной проверки<Field aria-label="Пароль двухэтапной проверки" type="password" autoComplete="off"
          value={value} maxLength={256} onChange={event => type(event.target.value)} /></label>}
      </fieldset>
      {login?.step === 'code' && <p>{via[login.via]}</p>}
      {login?.step === 'password' && login.hint && <p>Подсказка: {login.hint}</p>}
      <p>Номер, код и пароль уходят прямо в Telegram и нигде не сохраняются. Сессия хранится зашифрованной в папке «Потока».</p>
      <div className="preference-actions">
        <Button variant="primary" type="submit" disabled={busy || !value.trim()}>{busy ? 'Подождите…' : 'Продолжить'}</Button>
        {step !== 'phone' && <Button disabled={busy} onClick={() => void leave(true)}>Начать заново</Button>}
        <Button disabled={busy} onClick={close}>Закрыть</Button>
      </div>
    </form>}
    {login?.step === 'ready' && <>
      <p>Вы вошли как {login.user}. «Поток» читает только отмеченные чаты. Каналы, боты и «Избранное» не предлагаются.</p>
      {!chats && busy && <p role="status">Загружаем чаты…</p>}
      {chats && !chats.length && <p>Личных чатов и групп не нашлось.</p>}
      {!!chats?.length && <fieldset className="telegram-chats" disabled={busy}>
        <legend>Чаты</legend>
        {chats.map(chat => <label key={chat.id}><input type="checkbox" checked={chosen.includes(chat.id)}
          disabled={!chosen.includes(chat.id) && chosen.length >= 100}
          onChange={event => choose(event.target.checked ? [...chosen, chat.id] : chosen.filter(id => id !== chat.id))} />
          <span>{chat.title}</span><small>{chat.kind === 'group' ? 'Группа' : 'Личный чат'}</small></label>)}
      </fieldset>}
      {!!missing.length && <p>Выбранных чатов, которых больше нет в списке: {missing.length}. Их могли удалить или перенести в архив.{' '}
        <Button variant="text" disabled={busy} onClick={() => choose(chosen.filter(id => !missing.includes(id)))}>Убрать их</Button></p>}
    </>}
    {step !== 'phone' && step !== 'code' && step !== 'password' && (leaving ? <div className="preference-actions">
      <span>Выйти из Telegram? Беседы Telegram исчезнут из «Связи».</span>
      <Button variant="primary" disabled={busy} onClick={() => void leave(false)}>Выйти</Button>
      <Button disabled={busy} onClick={() => setLeaving(false)}>Отмена</Button>
    </div> : <div className="preference-actions">
      {step === 'ready' && chats && <Button variant="primary" disabled={busy} onClick={() => void save()}>Сохранить чаты</Button>}
      {step === 'unsupported' && <Button variant="primary" disabled={busy} onClick={() => void leave(true)}>Начать заново</Button>}
      {!login && !busy && <Button variant="tonal" onClick={() => void run(() => show(telegram.session(name)))}>Повторить</Button>}
      {step === 'ready' && <Button disabled={busy} onClick={() => setLeaving(true)}>Выйти из Telegram</Button>}
      <Button disabled={busy && !!login} onClick={close}>Закрыть</Button>
    </div>)}
  </div>
}
