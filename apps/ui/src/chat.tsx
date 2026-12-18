import { useEffect, useRef, useState } from 'react'
import { WorkflowLinks } from './workflow-links'
import { ArrowUp, Bot, CheckCircle2, CircleAlert, ExternalLink, MessageSquare, Square, SquarePen } from './icons'
import { Button, Card, Chip } from '@flow/design-system'
import { smokePrompt, type AuthStatus, type ChatState } from '@flow/shared'
import './chat.css'

export function useAccount() {
  const [account, setAccount] = useState<AuthStatus>()
  const [failed, setFailed] = useState(false)
  const [working, setWorking] = useState(false)
  const serial = useRef(0)
  const api = window.flow
  useEffect(() => {
    if (!api) return
    const request = ++serial.current
    const stop = api.on('auth.changed', next => {
      serial.current++
      setAccount(next)
      setFailed(false)
    })
    api.auth.status().then(value => {
      if (request === serial.current) { setAccount(value); setFailed(false) }
    }, () => { if (request === serial.current) setFailed(true) })
    return () => { serial.current++; stop() }
  }, [api])
  async function run(action: 'chatgpt' | 'apiKey' | 'logout' | 'refresh') {
    if (!api || working) return
    const request = ++serial.current
    setWorking(true)
    setFailed(false)
    try {
      const status = action === 'refresh' ? await api.auth.status() :
        action === 'logout' ? await api.auth.signOut({ pendingOnly: !!account?.pending }) : await api.auth.signIn({ method: action })
      if (request === serial.current) setAccount(status)
    } catch { if (request === serial.current) setFailed(true) }
    finally { setWorking(false) }
  }
  return { account, failed, working, run }
}

export type AccountControl = ReturnType<typeof useAccount>

export function CodexAccount({ account, failed, working, run }: AccountControl) {
  const connected = account?.available
  const pending = account?.pending
  const replay = account?.mode === 'replay'
  return (
    <Card className="config codex-account">
      <header>
        <h2>Codex</h2>
        {account?.version && <code>v{account.version}</code>}
      </header>
      {!window.flow ? <p>Подключение доступно в настольном приложении «Поток».</p> : (
        <>
          <div className="account-status" role="status" data-connected={!!connected}>
            {connected ? <CheckCircle2 size={19} aria-hidden /> : <CircleAlert size={19} aria-hidden />}
            {replay ? 'Тестовый режим · воспроизведение записи' :
              !account ? 'Проверяем подключение…' : !account.online ? 'Сервер Codex недоступен' :
              pending ? 'Завершите вход в браузере' : !connected ? 'Вход не выполнен' :
              account.method === 'apiKey' ? 'Выполнен вход по ключу API' : 'Выполнен вход через ChatGPT'}
          </div>
          {!replay && !connected && <p>
            {account?.online === false ? 'Проверьте установку Codex и повторите подключение.' :
              '«Поток» использует отдельный профиль. При входе через ChatGPT содержимое ваших сообщений обрабатывается OpenAI.'}
          </p>}
          {connected && <div className="codex-profile">
            <span>{replay ? 'Пример диалога' : account.mode === 'smoke' ? 'Разовый сеанс' : 'Отдельный профиль «Потока»'}</span>
            <p>{replay ? 'В чате можно отправить два сообщения из записи. Они не передаются в сеть.' :
              account.mode === 'smoke' ? 'После закрытия проверочного сеанса потребуется войти снова.' :
              'Ваши личные настройки Codex не меняются. Доступны текстовые запросы без файлов и снимков.'}</p>
            {account.memoryAccess === 'ready' && <a href="#/memory">Настройки памяти</a>}
          </div>}
          <div className="account-actions">
            {connected && <a href="#/chat"><MessageSquare size={16} aria-hidden />Открыть чат</a>}
            {connected || pending ? (
              <Button disabled={working} onClick={() => void run('logout')}>{pending ? 'Отменить вход' : 'Выйти'}</Button>
            ) : account?.online ? (
              <>
                <Button variant="primary" disabled={working} onClick={() => void run('chatgpt')}>
                  {replay ? 'Подключить запись' : 'Войти через ChatGPT'}<ExternalLink size={16} aria-hidden />
                </Button>
                {account.mode === 'live' && <Button disabled={working} onClick={() => void run('apiKey')}>Использовать сохранённый ключ API</Button>}
              </>
            ) : null}
            {(!account?.online || pending) && <Button disabled={working} onClick={() => void run('refresh')}>Проверить снова</Button>}
          </div>
          {!connected && !pending && account?.mode === 'live' && account.online && <details>
            <summary>Как сохранить ключ API</summary>
            <p>Закройте приложение и запустите <code>pnpm --filter @flow/desktop run set-api-key</code> в терминале проекта с тем же FLOW_HOME. Ввод ключа скрыт. После сохранения откройте «Поток» снова.</p>
          </details>}
          {account?.loginError && !connected && <p role="alert">{account.loginError === 'credentials'
            ? 'Вход подтверждён, но система не сохранила его. Проверьте доступ к хранилищу ключей и повторите вход.'
            : 'Вход не завершён. Начните его заново и дождитесь подтверждения в браузере.'}</p>}
          {failed && <p role="alert">Не удалось изменить подключение. Проверьте доступность сервера и хранилища ключей.</p>}
        </>
      )}
    </Card>
  )
}

const errors = {
  failed: 'Ответ не получен. Проверьте подключение и повторите запрос.',
  interrupted: 'Ответ остановлен.',
  cancelUnconfirmed: 'Не удалось подтвердить остановку. Связь с этим тредом закрыта.',
  timeout: 'Время ожидания ответа истекло.',
  offline: 'Соединение с Codex прервалось.',
  unauthorized: 'Чтобы продолжить, войдите в Codex.',
}

export function Chat({ account }: AccountControl) {
  const [state, setState] = useState<ChatState>()
  const [draft, setDraft] = useState('')
  const generation = useRef<number | undefined>(undefined)
  const [loadFailed, setLoadFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const [error, setError] = useState<'send' | 'cancel' | 'change'>()
  const serial = useRef(0)
  const [sending, setSending] = useState(false)
  const [changing, setChanging] = useState(false)
  const bottom = useRef<HTMLDivElement>(null)
  const api = window.flow
  useEffect(() => {
    if (!api) return
    const request = ++serial.current
    function receive(next: ChatState) {
      serial.current++
      if (next.generation !== generation.current) {
        setDraft('')
        generation.current = next.generation
      }
      setLoadFailed(false)
      setError(undefined)
      setState(next)
    }
    const stop = api.on('chat.changed', receive)
    api.chat.state('main').then(value => {
      if (request === serial.current) receive(value)
    }, () => { if (request === serial.current) setLoadFailed(true) })
    return () => { serial.current++; stop() }
  }, [api, retry])
  useEffect(() => { bottom.current?.scrollIntoView({ block: 'nearest' }) }, [state])

  if (!account?.available) return <Card className="chat-empty">
    <Bot size={34} aria-hidden />
    <h2>Чат с Codex</h2>
    <p>{!api ? 'Чат доступен в настольном приложении.' : !account ? 'Проверяем подключение…' :
      account.pending ? 'Завершите вход в браузере.' : 'Чтобы начать разговор, подключите Codex.'}</p>
    <a href="#/connections">Перейти к подключениям</a>
  </Card>

  if (!state) return <Card><p role={loadFailed ? 'alert' : 'status'}>{loadFailed
    ? 'Не удалось открыть чат. Проверьте подключение Codex.' : 'Открываем чат…'}</p>
    {loadFailed && <Button onClick={() => { setLoadFailed(false); setRetry(n => n + 1) }}>Повторить</Button>}
  </Card>

  async function updateConversation(enable?: boolean) {
    if (!api || changing || sending || state?.busy) return
    setChanging(true)
    const request = ++serial.current
    setError(undefined)
    try {
      if (enable === undefined) {
        await api.chat.new()
        setDraft('')
      } else await api.memory.codex.setForThread('main', enable)
    } catch { if (request === serial.current) setError('change') }
    finally { setChanging(false) }
  }
  async function send() {
    if (!api || !draft.trim() || !state || state.busy || sending || changing) return
    setSending(true)
    const request = ++serial.current
    setError(undefined)
    try {
      await api.chat.send({ threadId: state.threadId, generation: state.generation, text: draft.trim() })
      if (generation.current === state.generation) setDraft('')
    } catch { if (request === serial.current) setError('send') }
    finally { setSending(false) }
  }
  async function cancel() {
    if (!api || !state?.busy) return
    const request = ++serial.current
    setError(undefined)
    try { await api.chat.cancel('main') }
    catch { if (request === serial.current) setError('cancel') }
  }
  const smoke = account.mode === 'smoke'
  const replay = account.mode === 'replay'
  return (
    <Card className="chat-shell">
      <header>
        <div><h2>Codex</h2><Chip>{replay ? 'Тестовая запись' : smoke ? 'Проверка подключения' : account.method === 'chatgpt' ? 'ChatGPT' : 'Ключ API'}</Chip></div>
        <div>
          {!smoke && <label className="memory-toggle" title={state?.memoryAvailable ?
            'Изменение применяется к этому чату. Ранее загруженный контекст сохранится до начала нового чата.' :
            'Включите память в настройках, чтобы использовать её в новых чатах.'}>
            Память
            <input className="flow-switch" type="checkbox" role="switch" aria-label="Память этого чата"
              checked={state?.memoryEnabled === true} disabled={!state?.memoryAvailable || changing || sending || state.busy}
              onChange={event => void updateConversation(event.target.checked)} />
          </label>}
          <Button disabled={!state?.messages.length || state.busy || changing || sending} onClick={() => void updateConversation()}>
            <SquarePen size={16} aria-hidden />Новый чат
          </Button>
        </div>
      </header>
      <div className="chat-content" role="log" aria-label="Сообщения чата">
        {!state?.messages.length && <div className="chat-empty">
          <MessageSquare size={34} aria-hidden />
          <h2>{replay ? 'Проверка чата' : 'Начните разговор'}</h2>
          <p>{replay ? 'Выберите записанный запрос. Проверка и согласование процесса пройдут на этом компьютере.' :
            'Для проверки используйте тестовые данные без кода, снимков экрана и секретов.'}</p>
          <div className="chat-suggestions">
            {(replay ? ['Подготовь сводку по billing-api', 'Проверка связи', 'Продолжить проверку'] : [smokePrompt]).map(prompt =>
              <Button key={prompt} onClick={() => setDraft(prompt)}>{prompt}</Button>)}
          </div>
        </div>}
        {state?.messages.map((message, index) =>
          <article key={index} data-role={message.role}>
            <strong>{message.role === 'user' ? 'Вы' : 'Codex'}</strong>
            <p>{message.text}</p>
            {message.links && <WorkflowLinks links={message.links} />}
          </article>)}
        {replay && !state.busy && state.messages.at(-1)?.links?.some(link => link.kind === 'draft') &&
          <Button className="chat-follow" variant="tonal" onClick={() => setDraft('Сделай сводку короче')}>Сделай сводку короче</Button>}
        {error === 'change' && <p role="alert">Не удалось изменить настройки чата. Повторите попытку.</p>}
        {state?.busy && <p className="waiting" role="status">Codex готовит ответ…</p>}
        {state?.error && <p role="alert">{replay && state.error === 'failed' ?
          'Не удалось завершить записанный запрос. Проверьте доступ к инструментам и состояние черновика.' : errors[state.error]}</p>}
        <div ref={bottom} />
      </div>
      <form className="composer" onSubmit={event => { event.preventDefault(); void send() }}>
        <textarea aria-label="Сообщение" placeholder="Введите сообщение…" rows={3} value={draft} maxLength={16000}
          readOnly={smoke} disabled={sending} onChange={event => setDraft(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              void send()
            }
          }} />
        <div>
          <small>{replay ? 'Воспроизведение без сети' : smoke ? 'Только проверочный запрос' : 'Только текст · без доступа к репозиториям'}</small>
          {state?.busy ? <Button type="button" onClick={() => void cancel()}>
            <Square size={14} aria-hidden />Остановить
          </Button> :
            <Button type="submit" variant="primary" disabled={!draft.trim() || sending || changing || !state} aria-label="Отправить сообщение">
              <ArrowUp size={19} aria-hidden />Отправить
            </Button>}
        </div>
        {error === 'cancel' && <p role="alert">Не удалось подтвердить остановку. Проверьте состояние чата.</p>}
        {error === 'send' && <p role="alert">Не удалось отправить сообщение. Проверьте подключение и уберите возможные секреты.</p>}
      </form>
    </Card>
  )
}
