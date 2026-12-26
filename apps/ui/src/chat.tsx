import { useServerExamples } from './external-policies'
import { Remember } from './memory-review'
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { RouteSelect, Transcript } from './chat-routes'
import { Briefing } from './briefing'
import { ContextButton, ModelChoice, useModels } from './chat-context'
import { useWidth, WorkPanel, type PanelTab } from './chat-panel'
import { PastSession, Sessions } from './chat-sessions'
import { ArrowUp, Bot, MessageSquare, PanelOpen, RightPanel, Square, SquarePen } from './icons'
import { Button, Card, Chip } from '@flow/design-system'
import { sampleQuestion, type ChatRoute, smokePrompt, type ChatState, type Conversation, type SessionModel } from '@flow/shared'
import type { AccountControl } from './account'
import './chat.css'

const errors = {
  failed: 'Ответ не получен. Проверьте подключение и повторите запрос.',
  interrupted: 'Ответ остановлен.',
  memorySync: 'После ошибки сохранения не удалось восстановить настройку памяти этого чата. Начните новую сессию и проверьте переключатель памяти.',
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

// The list stands beside the chat in a wide window and over it in a narrow one.
const roomy = '(min-width: 1100px)'

export function Chat({ account, pending: decisions = 0, browser = false, browserShown }: AccountControl & {
  pending?: number; /** A link of a text opened a page: show the browser. */ browser?: boolean; browserShown?: () => void
}) {
  const [state, setState] = useState<ChatState>()
  const serverPrompts = useServerExamples(state?.route?.kind === 'design' && !state.messages.length ? state.generation : undefined)
  const [past, showPast] = useState<Conversation>()
  const [listed, showList] = useState(() => matchMedia(roomy).matches)
  const composer = useRef<HTMLTextAreaElement>(null)
  const pending = useRef<{ key: string; text: string } | undefined>(undefined)
  const [draft, setDraft] = useState('')
  const generation = useRef<number | undefined>(undefined)
  const [loadFailed, setLoadFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const [error, setError] = useState<'send' | 'cancel' | 'change' | 'model'>()
  const serial = useRef(0)
  const [sending, setSending] = useState(false)
  const [changing, setChanging] = useState(false)
  const bottom = useRef<HTMLDivElement>(null)
  const [panel, showPanel] = useState<PanelTab>()
  const [panelWidth, resizePanel] = useWidth()
  const opener = useRef<HTMLElement | null>(null)
  // A choice takes a moment to be checked: the picker shows it at once and the next message waits for it.
  const [choice, setChoice] = useState<SessionModel>()
  const choosing = useRef(Promise.resolve(true))
  const models = useModels(!!account?.available && account.mode !== 'smoke', state?.epoch)
  const api = window.flow
  useEffect(() => {
    if (!api) return
    const request = ++serial.current
    function receive(next: ChatState) {
      serial.current++
      if (next.generation !== generation.current) {
        showPast(undefined)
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
  useEffect(() => { bottom.current?.scrollIntoView({ block: 'nearest' }) }, [state, panel])
  useEffect(() => {
    if (!browser) return
    showPanel('browser')
    browserShown?.()
  }, [browser, browserShown])

  if (!account?.available) return <Card className="chat-empty">
    <Bot size={34} aria-hidden />
    <h2>Чат с Codex</h2>
    <p>{!api ? 'Чат доступен в настольном приложении.' : !account ? 'Проверяем подключение…' :
      account.pending ? 'Завершите вход в браузере.' : 'Чтобы начать разговор, подключите Codex.'}</p>
    <a href="#/extensions/connections">Перейти к подключениям</a>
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
        composer.current?.focus()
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
  function chooseModel(next: SessionModel) {
    if (!api || !state) return
    const { threadId, generation: started } = state
    setError(undefined)
    setChoice(next)
    const request = choosing.current.then(() => api.chat.model({ threadId, generation: started, ...next })).then(() => true, () => {
      if (generation.current === started) setError('model')
      return false
    }).finally(() => { if (choosing.current === request) setChoice(undefined) })
    choosing.current = request
  }
  async function send() {
    if (!api || past || !draft.trim() || !state || state.busy || sending || changing) return
    setSending(true)
    setError(undefined)
    // Without the chosen model the message stays in the field, with the reason under it.
    if (!await choosing.current) {
      choosing.current = Promise.resolve(true)
      setError('model')
      return setSending(false)
    }
    const request = ++serial.current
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
    kind === 'process' ? ['Собери сводку за ночь'] : kind === 'branch' ? ['Расскажи, что лежит в этой ветке', 'Запусти тесты и расскажи, что упало'] :
      ['Проверка связи', design, scheduled, watchPrompt, 'Показывай суммы в рублях', 'В какой валюте показать расходы?']
  const smoke = account.mode === 'smoke'
  const replay = account.mode === 'replay'
  const blocked = state.busy || changing || sending
  const narrow = () => { if (!matchMedia(roomy).matches) showList(false) }
  function enter(next: ChatState) {
    serial.current++
    generation.current = next.generation
    pending.current = undefined
    showPast(undefined)
    setError(undefined)
    setDraft('')
    setState(next)
    narrow()
    composer.current?.focus()
  }
  const list = !!state.route && listed
  // A process and a recorded question run with the models of their own steps.
  const tunable = !past && (kind === 'personal' || kind === 'design' || kind === 'watch' || kind === 'mcp')
  const openPanel = (tab: PanelTab) => {
    opener.current = document.activeElement as HTMLElement | null
    showPanel(value => value === tab ? undefined : tab)
  }
  const closePanel = () => { showPanel(undefined); opener.current?.focus() }
  const personal = kind === 'personal' && account.mode === 'live' && account.method === 'chatgpt'
  const note = replay ? 'Воспроизведение без сети' : smoke ? 'Только проверочный запрос' :
    kind === 'mcp' ? 'Только чтение · личная память отключена' :
    state.browser ? 'Агент работает в браузере · сессия не запоминается' :
    personal ? 'После изменения подключений MCP начните новый чат' : 'Только текст · без доступа к репозиториям'
  return <div className="chat-layout" data-list={list || undefined} data-panel={(!!panel && !past) || undefined}
    style={{ '--panel-width': panelWidth + 'px' } as CSSProperties}>
    {list && <Sessions key={state.epoch} state={state} blocked={blocked} start={() => { narrow(); void updateConversation() }} hide={() => showList(false)}
      opened={enter} readOnly={next => { showPast(next); narrow() }}
      renamed={title => setState(value => value && { ...value, title })} />}
    <Card className="chat-shell">
      <header>
        <div className="chat-title">
          {state.route && !listed && <Button variant="icon" aria-label="Показать список сессий" title="Показать список сессий"
            onClick={() => showList(true)}><PanelOpen size={20} /></Button>}
          {!list && <Button variant="icon" aria-label="Новая сессия" title="Новая сессия" disabled={!state.messages.length || blocked}
            onClick={() => void updateConversation()}><SquarePen size={20} /></Button>}
          <h2>{past?.title ?? state.title ?? 'Новая сессия'}</h2>
        </div>
        <div>
          {state.route && <RouteSelect key={state.generation} generation={state.generation} route={state.route} live={account.mode === 'live'} disabled={!!past || blocked} choose={route => void choose(route)} />}
          <Chip>{replay ? 'Тестовая запись' : smoke ? 'Проверка подключения' : account.method === 'chatgpt' ? 'ChatGPT' : 'Ключ API'}</Chip>
          {!past && kind === 'personal' && !smoke && <label className="memory-toggle" title={state?.memoryAvailable ?
            'Изменение применяется к этой сессии. Уже загруженный контекст сохранится до начала новой.' :
            'Включите память в настройках, чтобы использовать её в новых сессиях.'}>
            Память
            <input className="flow-switch" type="checkbox" role="switch" aria-label="Память этого чата"
              checked={state?.memoryEnabled === true} disabled={!state?.memoryAvailable || blocked}
              onChange={event => void updateConversation(event.target.checked)} />
          </label>}
          {!past && <Button variant="icon" aria-label="Рабочая панель" title="Рабочая панель" aria-expanded={!!panel}
            onClick={() => openPanel('changes')}><RightPanel size={20} /></Button>}
        </div>
      </header>
      {past ? <PastSession past={past} generation={state.generation} close={() => showPast(undefined)} /> : <>
      <div className="chat-content" role="log" aria-label="Сообщения чата">
        {!state.messages.length && state.route && <Briefing pending={decisions} />}
        {!state?.messages.length && <div className="chat-empty">
          <MessageSquare size={34} aria-hidden />
          <h2>{kind === 'mcp' ? 'Что найти через MCP?' :
            kind === 'watch' ? 'За чем следить?' :
            kind === 'question' ? 'Спросите об учебном проекте' :
            kind === 'process' ? 'Запустите процесс сообщением' :
            kind === 'design' ? 'Опишите задачу для процесса' : 'Начните разговор'}</h2>
          <p>{kind === 'mcp' ? <>Доступны только подтверждённые инструменты. После изменения <a href="#/extensions/mcp">MCP-серверов</a> начните новый чат.</> :
            kind === 'watch' ? 'Уведомление придёт во «Входящие». Срок по умолчанию — 14 дней.' :
            kind === 'question' ? 'Только чтение. Ответ из записи содержит ссылки на файлы и строки.' :
            kind === 'process' ? 'Каждое сообщение запустит выбранную версию. Отправки требуют решения во «Входящих».' :
            replay ? 'Выберите запрос из записи. Проверка и согласование процесса пройдут на этом компьютере.' :
            kind === 'design' ? 'Codex подготовит черновик по вашим подключениям. Процесс начнёт работать только после вашего решения во «Входящих».' :
            personal ? <>Для чтения через MCP подтвердите инструменты в разделе <a href="#/extensions/mcp">«MCP-серверы»</a>.</> :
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
            <p>{state.memoryEnabled ? 'Начните новую сессию и спросите о валюте. В записи осталось 65 % лимита.' :
              'Память выключена. В новой сессии договорённость не сохранится.'}</p>
            <Button onClick={() => setDraft('Проверь источник из записи')}>Проверить исключение внешних данных</Button>
          </div>}
        {error === 'change' && <p role="alert">Не удалось изменить настройки чата. Повторите попытку.</p>}
        {state?.busy && <p className="waiting" role="status">Codex готовит ответ…</p>}
        {state?.error && <p role="alert">{replay && state.error === 'failed' ?
          'Не удалось завершить записанный запрос. Проверьте доступ к инструментам и состояние черновика.' : errors[state.error]}</p>}
        <div ref={bottom} />
      </div>
      <form className="composer" onSubmit={event => { event.preventDefault(); void send() }}>
        <textarea ref={composer} aria-label="Сообщение" placeholder="Введите сообщение…" rows={3} value={draft} maxLength={kind === 'process' ? 320 : 16000}
          readOnly={smoke} disabled={sending} onChange={event => setDraft(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              void send()
            }
          }} />
        <div>
          {tunable && !!models?.length && <ModelChoice choice={choice ?? state.model} models={models} disabled={sending || changing} choose={chooseModel} />}
          <small title={note}>{note}</small>
          <ContextButton usage={state.context} open={panel === 'context'} toggle={() => openPanel('context')} />
          {state?.busy ? <Button type="button" onClick={() => void cancel()}>
            <Square size={14} aria-hidden />Остановить
          </Button> :
            <Button type="submit" variant="primary" disabled={!draft.trim() || sending || changing || !state} aria-label="Отправить сообщение">
              <ArrowUp size={19} aria-hidden />Отправить
            </Button>}
        </div>
        {error === 'model' && <p role="alert">Не удалось сменить модель. Прежний выбор сохранён.</p>}
        {error === 'cancel' && <p role="alert">Не удалось подтвердить остановку. Проверьте состояние чата.</p>}
        {error === 'send' && <p role="alert">{kind === 'process' ? 'Проверьте доступность выбранной версии и текст сообщения. Маршрут сохранён.' : kind === 'question' ? 'Проверьте доступ к выбранной версии проекта. Доступен только вопрос из записи.' : 'Не удалось отправить сообщение. Проверьте подключение и уберите возможные секреты.'}</p>}
      </form></>}
    </Card>
    {panel && !past && <WorkPanel state={state} mcp={personal} tab={panel} choose={showPanel} close={closePanel} width={panelWidth} resize={resizePanel} />}
  </div>
}
