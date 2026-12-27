import { useServerExamples } from './external-policies'
import { MemoryBatchReview, Remember } from './memory-review'
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { RouteSelect, Transcript } from './chat-routes'
import { Briefing } from './briefing'
import { ContextButton, ModelChoice, useModels } from './chat-context'
import { useWidth, WorkPanel, type PanelTab } from './chat-panel'
import { openSession, PastSession, Sessions } from './chat-sessions'
import { Progress } from './chat-progress'
import { ComputerApproval } from './computer-cards'
import { useComputer } from './computer-use'
import { BrowserApproval } from './browser-review'
import { ObservedProposalCard } from './observation-cards'
import type { InboxData } from './inbox'
import { ArrowUp, Bot, MessageSquare, PanelOpen, RightPanel, Square, SquarePen } from './icons'
import { Button, Card, Chip } from '@flow/design-system'
import { observedOperation, sampleQuestion, type ChatRoute, smokePrompt, type ChatState, type Conversation, type SessionModel, type WatchProposalCard } from '@flow/shared'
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
const mailExample = 'Открой Почту и расскажи, что там важного'
const liveExamples = ['Что ты умеешь?', mailExample, 'Какие у меня есть процессы и что они делают?', 'Что ты помнишь о моих делах?']

const observationRequest = (card: InboxData['pending'][number]): card is WatchProposalCard =>
  'proposal' in card && 'operation' in card.proposal && observedOperation(card.proposal.operation)
/** The cards the agent of this session waits with. They are in the Inbox as well. */
function sessionCards(cards: InboxData['pending'], session?: string) {
  return !session ? [] : cards.filter(card => 'computerRequest' in card ? card.computerRequest.conversation === session :
    'browserRequest' in card ? card.browserRequest.session === session : 'items' in card ? card.source.session === session :
    observationRequest(card) && card.proposal.conversation === session).sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

// The list stands beside the chat in a wide window and over it in a narrow one.
const roomy = '(min-width: 1100px)'

const none: InboxData['pending'] = []
export function Chat({ account, cards = none, open, browser = false, browserShown }: AccountControl & {
  /** What waits for the person's decision. */ cards?: InboxData['pending']; /** A saved session a note leads to (S8-09). */ open?: string; /** A link of a text opened a page: show the browser. */ browser?: boolean; browserShown?: () => void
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
  const [error, setError] = useState<'send' | 'cancel' | 'change' | 'model' | 'session'>()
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
  const waiting = sessionCards(cards, state?.session)
  const [programs] = useComputer(account?.mode === 'live' && account.method === 'chatgpt' && !!state && !state.messages.length)
  const [outcome, tell] = useState('')
  useEffect(() => { tell('') }, [state?.generation, state?.busy])
  // The chat follows what is written while the person is at its end, and leaves a reader where they are.
  const content = useRef<HTMLDivElement>(null)
  const atEnd = useRef(true)
  const own = state?.messages.filter(message => message.role === 'user' && !message.decision && !message.notice).length
  useEffect(() => { atEnd.current = true; bottom.current?.scrollIntoView({ block: 'nearest' }) }, [own, state?.session, state?.generation])
  const shown = !!state && !past
  useEffect(() => {
    const list = content.current
    if (!list) return
    const follow = () => { if (atEnd.current) list.scrollTop = list.scrollHeight }
    const grown = new MutationObserver(follow), sized = new ResizeObserver(follow)
    grown.observe(list, { childList: true, subtree: true, characterData: true })
    sized.observe(list)
    follow()
    return () => { grown.disconnect(); sized.disconnect() }
  }, [shown])
  useEffect(() => {
    if (!browser) return
    showPanel('browser')
    browserShown?.()
  }, [browser, browserShown])

  // Once: the address then names the chat alone, and the same link works again.
  const wanted = state && account?.available ? open : undefined
  useEffect(() => {
    if (!wanted) return
    location.replace('#/overview')
    if (wanted === state?.session) return
    void openSession(generation.current!, wanted).then(result => {
      if ('next' in result) enter(result.next)
      else showPast(result.past)
    }, () => setError('session'))
  }, [wanted])

  if (!account?.available) return <Card className="chat-empty">
    <Bot size={34} aria-hidden />
    <h2>Чат с Codex</h2>
    <p>{!api ? 'Чат доступен в настольном приложении.' : !account ? 'Проверяем подключение…' :
      account.pending ? 'Завершите вход в браузере.' : 'Чтобы начать разговор, подключите Codex.'}</p>
    <a href="#/extensions/connections">Войти в Codex</a>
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
  const tunable = !past && (kind === 'personal' || kind === 'design' || kind === 'watch')
  const openPanel = (tab: PanelTab) => {
    opener.current = document.activeElement as HTMLElement | null
    showPanel(value => value === tab ? undefined : tab)
  }
  const closePanel = () => { showPanel(undefined); opener.current?.focus() }
  const personal = kind === 'personal' && account.mode === 'live' && account.method === 'chatgpt'
  const note = replay ? 'Воспроизведение без сети' : smoke ? 'Только проверочный запрос' :
    personal ? state.external && 'Сессия не запоминается' : kind === 'branch' ? 'В копии ветки, без сети' : 'Только переписка'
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
          {(replay || smoke || account.method !== 'chatgpt') && <Chip>{replay ? 'Тестовая запись' : smoke ? 'Проверка подключения' : 'Ключ API'}</Chip>}
          {!past && kind === 'personal' && !smoke && <label className="memory-toggle" title={state.external ? 'В сессии есть данные с сайтов, серверов или из программ: Codex её не запоминает.' : state?.memoryAvailable ?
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
      {past ? <PastSession past={past} generation={state.generation} close={() => showPast(undefined)}
        running={state.busy ? { title: state.title ?? 'Новая сессия', cards: waiting.length, stop: () => void cancel() } : undefined} /> : <>
      <div ref={content} className="chat-content" role="log" aria-label="Сообщения чата" onScroll={event => {
        const { scrollHeight, scrollTop, clientHeight } = event.currentTarget
        atEnd.current = scrollHeight - scrollTop - clientHeight < 24
      }}>
        {!state.messages.length && state.route && <Briefing pending={cards.length} />}
        {!state?.messages.length && <div className="chat-empty">
          <MessageSquare size={34} aria-hidden />
          <h2>{kind === 'watch' ? 'За чем следить?' :
            kind === 'question' ? 'Спросите об учебном проекте' :
            kind === 'process' ? 'Запустите процесс сообщением' :
            kind === 'design' ? 'Опишите задачу для процесса' : 'Начните разговор'}</h2>
          <p>{kind === 'watch' ? 'Уведомление придёт во «Входящие». Срок по умолчанию — 14 дней.' :
            kind === 'question' ? 'Только чтение. Ответ из записи содержит ссылки на файлы и строки.' :
            kind === 'process' ? 'Каждое сообщение запустит выбранную версию. Отправки требуют решения во «Входящих».' :
            replay ? 'Выберите запрос из записи. Проверка и согласование процесса пройдут на этом компьютере.' :
            kind === 'design' ? 'Codex подготовит черновик процесса. Он начнёт работать только после вашего решения во «Входящих».' :
            personal ? <>Агент работает с <a href="#/memory">памятью</a>, <a href="#/processes">процессами</a>, браузером, <a href="#/extensions/mcp">серверами MCP</a>{!programs || programs.reason === 'ready' ?
              <> и <a href="#/extensions/connections">программами на этом Mac</a>. Перед удалением и отправкой он спросит.</> : <>. <a href="#/extensions/connections">Программы на этом Mac</a> сейчас недоступны.</>}</> :
            'Для проверки используйте тестовые данные без кода, снимков экрана и секретов.'}</p>
          <div className="chat-suggestions">
            {(replay || kind === 'branch' ? examples : personal ? liveExamples.filter(prompt => prompt !== mailExample || !programs || programs.reason === 'ready') : [smokePrompt]).map(prompt =>
              <Button key={prompt} disabled={changing} onClick={() => prompt === watchPrompt && kind !== 'watch' ? void choose({ kind: 'watch' }, prompt) : (prompt === design || prompt === scheduled) && kind !== 'design' ? void choose({ kind: 'design' }, prompt) : setDraft(prompt)}>
                {prompt === scheduled ? 'Сводка по будням в 09:00' : prompt}
              </Button>)}
          </div>
        </div>}
        <Transcript key={'messages-' + state.generation} generation={state.generation} messages={state.messages} waiting={waiting.map(card => card.id)}
          session={kind === 'personal' && account.method === 'chatgpt' ? state.session : undefined} />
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
        {error === 'session' && <p role="alert">Эта сессия удалена. Заметки из неё остались в памяти.</p>}
        {error === 'change' && <p role="alert">Не удалось изменить настройки чата. Повторите попытку.</p>}
        {state.busy && <Progress key={'progress-' + state.generation} state={state} />}
        {waiting.map(card => 'computerRequest' in card ?
          <ComputerApproval key={card.id} card={card} generation={state.generation} onResult={tell} /> : 'browserRequest' in card ?
          <BrowserApproval key={card.id} card={card} generation={state.generation} onResult={tell} /> : 'items' in card ?
          <MemoryBatchReview here key={card.id + card.version} card={card} generation={state.generation} onResult={tell} /> :
          observationRequest(card) && observedOperation(card.proposal.operation) &&
          <ObservedProposalCard key={card.id} item={card} operation={card.proposal.operation} generation={state.generation} onResult={tell} />)}
        {outcome && <p className="waiting" role="status">{outcome}</p>}
        {state?.error && <p role="alert">{replay && state.error === 'failed' ?
          'Не удалось завершить записанный запрос. Проверьте доступ к инструментам и состояние черновика.' : errors[state.error]}</p>}
        <div ref={bottom} />
      </div>
      <form className="composer" onSubmit={event => { event.preventDefault(); void send() }}>
        <textarea ref={composer} aria-label="Сообщение" placeholder="Сообщение" rows={1} value={draft} maxLength={kind === 'process' ? 320 : 16000}
          readOnly={smoke} disabled={sending} onChange={event => setDraft(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              void send()
            }
          }} />
        <div>
          {tunable && !!models?.length && <ModelChoice choice={choice ?? state.model} models={models} disabled={sending || changing} choose={chooseModel} />}
          <small title={note || undefined}>{note}</small>
          <ContextButton usage={state.context} open={panel === 'context'} toggle={() => openPanel('context')} />
          {state?.busy ? <Button type="button" onClick={() => void cancel()}>
            <Square size={14} aria-hidden />Остановить
          </Button> :
            <Button type="submit" variant="primary" className="composer-send" disabled={!draft.trim() || sending || changing || !state}
              aria-label="Отправить сообщение" title="Отправить">
              <ArrowUp size={20} aria-hidden />
            </Button>}
        </div>
        {error === 'model' && <p role="alert">Не удалось сменить модель. Прежний выбор сохранён.</p>}
        {error === 'cancel' && <p role="alert">Не удалось подтвердить остановку. Проверьте состояние чата.</p>}
        {error === 'send' && <p role="alert">{kind === 'process' ? 'Проверьте доступность выбранной версии и текст сообщения. Маршрут сохранён.' : kind === 'question' ? 'Проверьте доступ к выбранной версии проекта. Доступен только вопрос из записи.' : 'Не удалось отправить сообщение. Проверьте подключение и уберите возможные секреты.'}</p>}
      </form></>}
    </Card>
    {panel && !past && <WorkPanel state={state} tools={personal} tab={panel} choose={showPanel} close={closePanel} width={panelWidth} resize={resizePanel} />}
  </div>
}
