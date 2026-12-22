import { useServerExamples } from './external-policies'
import { Remember } from './memory-review'
import { useEffect, useRef, useState } from 'react'
import { ChatHistory, RouteSelect, Transcript } from './chat-routes'
import { ArrowUp, Bot, MessageSquare, Square, SquarePen } from './icons'
import { Button, Card, Chip } from '@flow/design-system'
import { sampleQuestion, type ChatRoute, smokePrompt, type ChatState } from '@flow/shared'
import type { AccountControl } from './account'
import './chat.css'

const errors = {
  failed: 'Ответ не получен. Проверьте подключение и повторите запрос.',
  interrupted: 'Ответ остановлен.',
  memorySync: 'После ошибки сохранения не удалось восстановить настройку памяти этого чата. Откройте новый чат и проверьте переключатель памяти.',
  cancelUnconfirmed: 'Не удалось подтвердить остановку. Связь с этим тредом закрыта.',
  timeout: 'Время ожидания ответа истекло.',
  offline: 'Соединение с Codex прервалось.',
  unauthorized: 'Чтобы продолжить, войдите в Codex.',
}

// Outside the test profile there are no recordings: the prompts only show how to ask (S6-17.3e4).
const liveExamples: Partial<Record<ChatRoute['kind'], string[]>> = {
  mcp: ['Какие серверы MCP и инструменты доступны в этом чате?'],
  design: ['По будням в 09:00 собирай новые ошибки Sentry и готовь сводку', 'Какие процессы у нас есть и что они делают?'],
  watch: ['Сообщи, когда задача перейдёт в статус «Готово»', 'Покажи мои наблюдения'],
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
  const requests = ['Следи за ответом Олега в Mattermost','Следи за письмом Веры о стенде','Следи за ответом Дениса в Telegram']
  const match = state.messages.findLast(m=>requests.includes(m.text))
  const speaker = match && ['Олега','Веры','Дениса'][requests.indexOf(match.text)]
  const stopWatching = 'Сними наблюдение за PAY-241'
  const design = 'Подготовь сводку по billing-api'
  const scheduled = 'По будням в 09:00 собирай ночные ошибки Sentry по billing-api и готовь сводку для #billing.'
  const examples = kind === 'watch' ? [watchPrompt, 'Подготовь напоминание по PAY-241', stopWatching,...requests] : kind === 'question' ? [sampleQuestion] : kind === 'design' ? [design, scheduled, ...serverPrompts] :
    kind === 'process' ? ['Собери сводку за ночь'] :
      ['Проверка связи', design, scheduled, watchPrompt, 'Показывай суммы в рублях', 'В какой валюте показать расходы?']
  const smoke = account.mode === 'smoke'
  const replay = account.mode === 'replay'
  const personal = kind === 'personal' && account.mode === 'live' && account.method === 'chatgpt'
  return (
    <Card className="chat-shell">
      <header>
        <div>{state.route ? <RouteSelect key={state.generation} generation={state.generation} route={state.route} live={account.mode === 'live'} disabled={history || changing || sending || state.busy} choose={route => void choose(route)} /> : <h2>Codex</h2>}<Chip>{replay ? 'Тестовая запись' : smoke ? 'Проверка подключения' : account.method === 'chatgpt' ? 'ChatGPT' : 'Ключ API'}</Chip></div>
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
          <h2>{kind === 'mcp' ? 'Что найти через MCP?' :
            kind === 'watch' ? 'За чем следить?' :
            kind === 'question' ? 'Спросите об учебном проекте' :
            kind === 'process' ? 'Запустите процесс сообщением' :
            kind === 'design' ? 'Опишите задачу для процесса' : 'Начните разговор'}</h2>
          <p>{kind === 'mcp' ? <>Доступны только подтверждённые инструменты. После изменения <a href="#/connections">подключений</a> начните новый чат.</> :
            kind === 'watch' ? 'Уведомление придёт во «Входящие». Срок по умолчанию — 14 дней.' :
            kind === 'question' ? 'Только чтение. Ответ из записи содержит ссылки на файлы и строки.' :
            kind === 'process' ? 'Каждое сообщение запустит выбранную версию. Отправки требуют решения во «Входящих».' :
            replay ? 'Выберите запрос из записи. Проверка и согласование процесса пройдут на этом компьютере.' :
            kind === 'design' ? 'Codex подготовит черновик по вашим подключениям. Процесс начнёт работать только после вашего решения во «Входящих».' :
            personal ? <>Для чтения через MCP подтвердите инструменты в разделе <a href="#/connections">«Подключения»</a>.</> :
            'Для проверки используйте тестовые данные без кода, снимков экрана и секретов.'}</p>
          <div className="chat-suggestions">
            {(replay ? examples : personal ? ['Какие у меня есть MCP-серверы?', smokePrompt] : liveExamples[kind] ?? [smokePrompt]).map(prompt =>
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
          <div className="chat-suggestions">{(speaker?['Сообщай о каждом ответе от '+speaker,'Больше не жди ответа от '+speaker]:[stopWatching]).map(text=>
            <Button key={text} variant="tonal" onClick={()=>setDraft(text)}>{text}</Button>)}</div>}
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
          <small>{kind === 'mcp' ? 'Только чтение · личная память отключена' :
            personal ? 'После изменения подключений MCP начните новый чат' :
            replay ? 'Воспроизведение без сети' : smoke ? 'Только проверочный запрос' : 'Только текст · без доступа к репозиториям'}</small>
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
