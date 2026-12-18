import { useServerExamples } from './external-policies'
import { Remember } from './memory-review'
import { useEffect, useRef, useState } from 'react'
import { ChatHistory, RouteSelect, Transcript } from './chat-routes'
import { ArrowUp, Bot, CheckCircle2, CircleAlert, ExternalLink, MessageSquare, Square, SquarePen } from './icons'
import { Button, Card, Chip } from '@flow/design-system'
import { sampleQuestion, type ChatRoute, smokePrompt, type AuthStatus, type ChatState } from '@flow/shared'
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
            <p>{replay ? 'Чат использует тестовые записи. Сообщения остаются на этом компьютере.' :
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
  memorySync: 'После ошибки сохранения не удалось восстановить настройку памяти этого чата. Откройте новый чат и проверьте переключатель памяти.',
  cancelUnconfirmed: 'Не удалось подтвердить остановку. Связь с этим тредом закрыта.',
  timeout: 'Время ожидания ответа истекло.',
  offline: 'Соединение с Codex прервалось.',
  unauthorized: 'Чтобы продолжить, войдите в Codex.',
}

export function Chat({ account }: AccountControl) {
  const [state, setState] = useState<ChatState>()
  const serverPrompts = useServerExamples(state?.route?.kind === 'design' && !state.messages.length ? state.generation : undefined)
  const [history, showHistory] = useState(false)
  const pending = useRef<{ key: string; text: string } | undefined>(undefined)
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
        showHistory(false)
        pending.current = undefined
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
  async function choose(route: ChatRoute, initial = '') {
    if (!api || changing || sending || !state || state.busy) return
    setChanging(true)
    setError(undefined)
    const request = ++serial.current
    try {
      const next = await api.chat.route({ threadId: 'main', generation: state.generation, route })
      if (generation.current === next.generation || request === serial.current) {
        generation.current = next.generation
        setState(next)
        setDraft(initial)
      }
    } catch { if (request === serial.current) setError('change') }
    finally { setChanging(false) }
  }
  async function send() {
    if (!api || history || !draft.trim() || !state || state.busy || sending || changing) return
    setSending(true)
    const request = ++serial.current
    setError(undefined)
    try {
      const text = draft.trim()
      if (pending.current?.text !== text) pending.current = { text, key: crypto.randomUUID() }
      if (state.route?.kind === 'question' && state.route.project) {
        await api.repos.ask({ threadId: state.threadId, generation: state.generation, text, project: state.route.project })
      } else await api.chat.send({ threadId: state.threadId, generation: state.generation, text, requestId: pending.current.key })
      if (generation.current === state.generation) { pending.current = undefined; setDraft('') }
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
  const kind = state.route?.kind ?? 'personal'
  const lastRun = state.messages.at(-1)?.links?.find(link => link.kind === 'run')
  const watchPrompt = 'Следи за PAY-241 до Done'
  const stopWatching = 'Сними наблюдение за PAY-241'
  const design = 'Подготовь сводку по billing-api'
  const scheduled = 'По будням в 09:00 собирай ночные ошибки Sentry по billing-api и готовь сводку для #billing.'
  const examples = kind === 'watch' ? [watchPrompt, 'Подготовь напоминание по PAY-241', stopWatching] : kind === 'question' ? [sampleQuestion] : kind === 'design' ? [design, scheduled, ...serverPrompts] :
    kind === 'process' ? ['Собери сводку за ночь'] :
      ['Проверка связи', design, scheduled, watchPrompt, 'Показывай суммы в рублях', 'В какой валюте показать расходы?']
  const smoke = account.mode === 'smoke'
  const replay = account.mode === 'replay'
  return (
    <Card className="chat-shell">
      <header>
        <div>{state.route ? <RouteSelect key={state.generation} generation={state.generation} route={state.route} disabled={history || changing || sending || state.busy} choose={route => void choose(route)} /> : <h2>Codex</h2>}<Chip>{replay ? 'Тестовая запись' : smoke ? 'Проверка подключения' : account.method === 'chatgpt' ? 'ChatGPT' : 'Ключ API'}</Chip></div>
        <div>
          {state.route && <Button onClick={() => showHistory(!history)}>{history ? 'К чату' : 'История'}</Button>}
          {!history && kind === 'personal' && !smoke && <label className="memory-toggle" title={state?.memoryAvailable ?
            'Изменение применяется к этому чату. Ранее загруженный контекст сохранится до начала нового чата.' :
            'Включите память в настройках, чтобы использовать её в новых чатах.'}>
            Память
            <input className="flow-switch" type="checkbox" role="switch" aria-label="Память этого чата"
              checked={state?.memoryEnabled === true} disabled={!state?.memoryAvailable || changing || sending || state.busy}
              onChange={event => void updateConversation(event.target.checked)} />
          </label>}
          {!history && <Button disabled={!state?.messages.length || state.busy || changing || sending} onClick={() => void updateConversation()}>
            <SquarePen size={16} aria-hidden />Новый чат
          </Button>}
        </div>
      </header>
      {history ? <ChatHistory key={state.generation} generation={state.generation} /> : <>
      <div className="chat-content" role="log" aria-label="Сообщения чата">
        {!state?.messages.length && <div className="chat-empty">
          <MessageSquare size={34} aria-hidden />
          <h2>{kind === 'watch' ? 'За чем следить?' : kind === 'question' ? 'Спросите об учебном проекте' : kind === 'process' ? 'Запустите процесс сообщением' : kind === 'design' ? 'Опишите задачу для процесса' : 'Начните разговор'}</h2>
          <p>{kind === 'watch' ? 'Уведомление придёт во «Входящие». Срок по умолчанию — 14 дней.' : kind === 'question' ? 'Только чтение. Ответ из записи содержит ссылки на файлы и строки.' : kind === 'process' ? 'Каждое сообщение запустит выбранную версию. Отправок во внешние сервисы нет.' : replay ? 'Выберите запрос из записи. Проверка и согласование процесса пройдут на этом компьютере.' :
            'Для проверки используйте тестовые данные без кода, снимков экрана и секретов.'}</p>
          <div className="chat-suggestions">
            {(replay ? examples : [smokePrompt]).map(prompt =>
              <Button key={prompt} disabled={changing} onClick={() => prompt === watchPrompt && kind !== 'watch' ? void choose({ kind: 'watch' }, prompt) : (prompt === design || prompt === scheduled) && kind !== 'design' ? void choose({ kind: 'design' }, prompt) : setDraft(prompt)}>
                {prompt === scheduled ? 'Сводка по будням в 09:00' : prompt}
              </Button>)}
          </div>
        </div>}
        <Transcript key={state.generation} generation={state.generation} messages={state.messages} />
        {state.route?.kind === 'process' && !state.busy && lastRun && state.messages.at(-2)?.role === 'user' &&
          <Remember key={state.generation + '-' + state.messages.length} generation={state.generation}
            origin={{ kind: 'chat', run: lastRun.runId }} text={state.messages.at(-2)!.text} />}

        {replay && !state.busy && state.messages.at(-1)?.links?.some(link => link.kind === 'draft') &&
          <Button className="chat-follow" variant="tonal" onClick={() => setDraft('Сделай сводку короче')}>Сделай сводку короче</Button>}
        {replay && kind === 'watch' && !state.busy && state.messages.length > 0 &&
          <Button className="chat-follow" variant="tonal" onClick={() => setDraft(stopWatching)}>{stopWatching}</Button>}
        {replay && kind === 'personal' && !state.busy && state.messages.at(-2)?.text === 'Показывай суммы в рублях' &&
          <div className="chat-next">
            <p>{state.memoryEnabled ? 'Откройте новый чат и спросите о валюте. В записи осталось 65 % лимита.' :
              'Память выключена. В новом чате договорённость не сохранится.'}</p>
            <Button onClick={() => setDraft('Проверь источник из записи')}>Проверить исключение внешних данных</Button>
          </div>}
        {error === 'change' && <p role="alert">Не удалось изменить настройки чата. Повторите попытку.</p>}
        {state?.busy && <p className="waiting" role="status">Codex готовит ответ…</p>}
        {state?.error && <p role="alert">{replay && state.error === 'failed' ?
          'Не удалось завершить записанный запрос. Проверьте доступ к инструментам и состояние черновика.' : errors[state.error]}</p>}
        <div ref={bottom} />
      </div>
      <form className="composer" onSubmit={event => { event.preventDefault(); void send() }}>
        <textarea aria-label="Сообщение" placeholder="Введите сообщение…" rows={3} value={draft} maxLength={kind === 'process' ? 320 : 16000}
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
        {error === 'send' && <p role="alert">{kind === 'process' ? 'Проверьте доступность выбранной версии и текст сообщения. Маршрут сохранён.' : kind === 'question' ? 'Проверьте доступ к выбранной версии проекта. Доступен только вопрос из записи.' : 'Не удалось отправить сообщение. Проверьте подключение и уберите возможные секреты.'}</p>}
      </form></>}
    </Card>
  )
}
