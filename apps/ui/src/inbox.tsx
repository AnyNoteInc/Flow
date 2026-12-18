import { useEffect, useRef, useState } from 'react'
import { Badge, Button, Card, Chip } from '@flow/design-system'
import type { InboxDecision, InboxItem, RunSummary, Verification } from '@flow/shared'
import { Activity, ArrowRight, Check, CheckCircle2, Clock, GitBranch, Inbox as InboxIcon,
  MessagesSquare, Monitor, Science, SquarePen } from './icons'
import { ConfigPanel } from './config'
import { useEngine } from './engine'
import './inbox.css'

const stateNames = {
  pending: 'Нужно решение', approved: 'Принято', returned: 'На доработке',
  rejected: 'Отклонено', expired: 'Прогон прерван',
}
const runNames = {
  queued: 'В очереди', running: 'В работе', waiting: 'Нужно решение', completed: 'Завершён',
  interrupted: 'Прерван', failed: 'Ошибка', cancelled: 'Отменён',
}
const runLink = (runId: string) => '#/processes?run=' + encodeURIComponent(runId)

export function useInbox() {
  const [items, setItems] = useState<InboxItem[]>([])
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(!!window.flow)
  const [runs, setRuns] = useState<RunSummary[]>([])
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let itemsSeq = 0
    let runsSeq = 0
    function refreshItems() {
      const token = ++itemsSeq
      api!.inbox.list().then(value => {
        if (token !== itemsSeq) return
        setItems(value)
        setFailed(false)
        setLoading(false)
      }, () => { if (token === itemsSeq) { setFailed(true); setLoading(false) } })
    }
    function refreshRuns() {
      const token = ++runsSeq
      api!.runs.list().then(value => { if (token === runsSeq) setRuns(value) },
        () => { if (token === runsSeq) setRuns([]) })
    }
    const stop = [api.on('inbox.new', refreshItems), api.on('inbox.changed', refreshItems),
      api.on('runs.changed', refreshRuns)]
    refreshItems()
    refreshRuns()
    return () => { itemsSeq++; runsSeq++; stop.forEach(off => off()) }
  }, [])
  return {
    failed, runs, loading, pending: items.filter(item => item.status === 'pending'),
    history: items.filter(item => item.status !== 'pending'),
  }
}
type InboxData = ReturnType<typeof useInbox>

function Changes({ diff }: { diff: string }) {
  const [expanded, setExpanded] = useState(false)
  const all = diff.trimEnd().split('\n')
  const selected = all.filter(line => /^[+-]/.test(line) && !/^(---|\+\+\+)/.test(line))
  const lines = expanded ? all : selected.slice(0, 6)
  return <section className="patch" aria-label="Изменения в коде">
    <header>
      <span><GitBranch size={18} />checkout.json</span>
      <Button variant="text" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? 'Свернуть' : 'Весь дифф'}
      </Button>
    </header>
    <pre tabIndex={0} aria-label="Дифф"><code>{lines.map((line, index) =>
      <span key={index} data-change={line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : undefined}>
        {line}{'\n'}
      </span>)}</code></pre>
  </section>
}

function Screenshot({ item, entry }: { item: InboxItem; entry: Verification['screenshots'][number] }) {
  const { id, version, digest } = item
  const dialog = useRef<HTMLDialogElement>(null)
  const anchor = useRef<HTMLDivElement>(null)
  const [url, setUrl] = useState<string>()
  const [error, setError] = useState(false)
  useEffect(() => {
    const node = anchor.current
    const api = window.flow
    if (!api || !node) return
    let open = true
    const observer = new IntersectionObserver(([item]) => {
      if (!item?.isIntersecting) return
      observer.disconnect()
      api.inbox.preview({ id, version, digest, key: entry.key }).then(
        value => { if (open) setUrl(value) }, () => { if (open) setError(true) },
      )
    })
    observer.observe(node)
    return () => { open = false; observer.disconnect() }
  }, [id, version, digest, entry.key, entry.digest])
  return <div className="screenshot" ref={anchor}>
    {error ? <span role="alert">Снимок «{entry.label}» недоступен или изменён</span> :
      <button type="button" aria-haspopup="dialog" disabled={!url} onClick={() => dialog.current?.showModal()}>
        {url && <img src={url} alt="" onError={() => setError(true)} />}
        <span>{entry.label}</span>
      </button>}
    <dialog ref={dialog} aria-label={entry.label} onClick={event => {
      if (event.target === dialog.current) dialog.current.close()
    }}>
      <header><h3>{entry.label}</h3>
        <Button variant="text" onClick={() => dialog.current?.close()}>Закрыть</Button>
      </header>
      {url && <img src={url} alt={entry.label + ' · Тестовая корзина'} />}
    </dialog>
  </div>
}

function ChangeCard({ item, onResult }: { item: InboxItem; onResult: (message: string) => void }) {
  const { content } = item
  const [mode, setMode] = useState<'return' | 'edit'>()
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const editor = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { if (mode) editor.current?.focus() }, [mode])
  const active = item.status === 'pending'
  const base = { id: item.id, version: item.version, digest: item.digest }
  async function decide(command: InboxDecision) {
    if (busy || !window.flow || !active) return
    setBusy(true)
    setError(false)
    try {
      await window.flow.inbox.decide(command)
      setMode(undefined)
      if (content.kind === 'computer') {
        onResult(command.decision === 'approve' ? 'Доступ разрешён. Снимки тестового окна появятся в карточке.' :
          'Доступ отклонён. Проверка в браузере пропущена.')
        return
      }
      onResult({ approve: 'Решение принято. Прогон продолжится.', edit: 'Черновик сохранён.',
        return: 'Комментарий передан разработчику.', reject: 'Изменения отклонены.' }[command.decision])
    } catch { setError(true) } finally { setBusy(false) }
  }
  const timestamp = new Date(item.createdAt)
  return <article className="decision-card" aria-label={item.title} data-current={active}>
    <header className="decision-source">
      <Chip>{content.kind === 'change' ? 'Sentry' : 'Computer Use'}</Chip>
      {content.kind === 'change' && <span>{content.issue} · {content.project}</span>}
      {!active && <Chip>{stateNames[item.status]}</Chip>}
      <time dateTime={item.createdAt} title={timestamp.toLocaleString('ru-RU')}>
        {timestamp.toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}
      </time>
    </header>
    <h2>{content.kind === 'computer' ? 'Проверка в браузере' : item.title}</h2>
    {content.kind === 'change' ? <>
      <p>{content.report}</p>
      <details className="decision-report">
        <summary>
          <Chip><Check size={18} />Тесты {content.tests.length} из {content.tests.length}</Chip>
          <Chip><Check size={18} />Ревью пройдено</Chip>
          <span>Отчёт</span>
        </summary>
        <ul>{content.tests.map(test => <li key={test}>{test}</li>)}</ul>
        <p>{content.review}</p>
      </details>
      <Changes diff={content.diff} />
      <div className="verification" data-mode={content.verification.mode}>
        <Monitor size={18} /><span>{content.verification.message}</span>
      </div>
      {content.verification.screenshots.length > 0 && <div className="evidence">
        {content.verification.screenshots.map(frame => <Screenshot key={frame.digest} item={item} entry={frame} />)}
      </div>}
      {mode !== 'edit' && <div className="decision-draft">
        <header>
          <h3>Черновик ответа в Mattermost</h3>
          {active && !mode && <Button variant="text" disabled={busy}
            onClick={() => { setText(content.draft); setMode('edit') }}><SquarePen size={18} />Править</Button>}
        </header>
        <p>{content.draft}</p>
      </div>}
      {mode && <form className="decision-editor" onSubmit={event => {
        event.preventDefault()
        if (text.trim()) void decide({ ...base, decision: mode, patch: text.trim() })
      }}>
        <label>{mode === 'edit' ? 'Черновик ответа в Mattermost' : 'Комментарий разработчику'}
          <textarea ref={editor} rows={3} required value={text} maxLength={mode === 'edit' ? 2000 : 1000}
            onChange={event => setText(event.target.value)} onKeyDown={event => {
              if (event.key === 'Escape') setMode(undefined)
            }} />
        </label>
        <footer>
          <Button type="submit" variant="primary" disabled={busy || !text.trim()}>
            {mode === 'edit' ? 'Сохранить черновик' : 'Вернуть с комментарием'}
          </Button>
          <Button variant="text" disabled={busy} onClick={() => { setMode(undefined); setError(false) }}>Отмена</Button>
        </footer>
      </form>}
    </> : <>
      <p>{item.title}</p>
      <p>{content.action}</p>
      <p className="decision-hint">Разрешение действует один раз. Вы можете продолжить без этой проверки.</p>
    </>}
    {active && !mode && <>
      {content.kind === 'change' && <p className="decision-hint">
        {content.round >= 3 && 'Лимит доработок достигнут. '}Решение завершит тестовый прогон. Отправка в GitLab и Mattermost отключена.
      </p>}
      <footer>
        <Button variant="primary" disabled={busy} onClick={() => void decide({ ...base, decision: 'approve' })}>
          <CheckCircle2 size={18} />{content.kind === 'change' ? 'Принять' : 'Разрешить'}
        </Button>
        {content.kind === 'change' && content.round < 3 && <Button disabled={busy}
          onClick={() => { setText(''); setMode('return') }}>Вернуть</Button>}
        <Button variant="text" disabled={busy} onClick={() => void decide({ ...base, decision: 'reject' })}>Отклонить</Button>
      </footer>
    </>}
    {error && <p role="alert">Не удалось сохранить решение. Обновите карточку, проверьте снимки и удалите из текста ключи доступа.</p>}
    <a className="run-link" href={runLink(item.runId)}>Открыть прогон <ArrowRight size={16} /></a>
  </article>
}

function Pulse({ runs, pending }: { runs: RunSummary[]; pending: number }) {
  const count = (status: RunSummary['status']) => runs.filter(run => run.status === status).length
  return <Card className="pulse">
    <header><h2><Activity size={22} />Прогоны</h2><a href="#/processes">Все <ArrowRight size={16} /></a></header>
    <dl>
      <div><dt>В работе</dt><dd>{count('running')}</dd></div>
      <div><dt>В очереди</dt><dd>{count('queued')}</dd></div>
      <div><dt>Завершены</dt><dd>{count('completed')}</dd></div>
      <div><dt>Ждут решения</dt><dd>{pending}</dd></div>
    </dl>
    {runs.length > 0 && <section>
      <h3>Последние</h3>
      {runs.slice(0, 3).map(run => <a href={runLink(run.id)} key={run.id}>
        <span>{run.event.issue?.shortId ?? run.event.title}</span>
        <Chip data-run={run.status}>{runNames[run.status]}</Chip>
      </a>)}
    </section>}
  </Card>
}

function Sample() {
  const { status } = useEngine()
  const [starting, setStarting] = useState(false)
  const [failed, setFailed] = useState(false)
  if (!status || status.state === 'unavailable') return null
  async function inject(screen = false) {
    if (!window.flow) return
    setStarting(true)
    setFailed(false)
    try {
      if (screen) {
        let current = await window.flow.computerUse.status()
        if (!current.simulated || !current.platformSupported) throw new Error('Unavailable')
        if (current.canInstall) current = await window.flow.computerUse.install()
        if (!current.simulated || current.reason !== 'ready') throw new Error('Unavailable')
      }
      await window.flow.runs.start({ workflowId: 'sentry-fix' })
    } catch { setFailed(true) } finally { setStarting(false) }
  }
  return <Card className="sample-start">
    <h2><Science size={22} />Разбор ошибок</h2>
    <p>Проверьте процесс на примере повторной оплаты. Данные останутся на этом компьютере.</p>
    <Button variant="tonal" disabled={starting || status.state !== 'ready'} onClick={() => void inject()}>
      {starting ? 'Создаём…' : status.state === 'starting' ? 'Запускаем движок…' : 'Подать тестовую ошибку'}
    </Button>
    {navigator.platform.startsWith('Mac') || navigator.platform.startsWith('Win') ?
      <Button variant="text" disabled={starting || status.state !== 'ready'} onClick={() => void inject(true)}>
        <Monitor size={18} />Запустить с показом экрана
      </Button> : null}
    {(failed || status.state === 'failed') && <p role="alert">Процесс недоступен. Проверьте движок и шаблон в разделе «Процессы».</p>}
  </Card>
}

export function Inbox({ tab, data, replay }: {
  tab: 'pending' | 'messages' | 'history'; data: InboxData; replay: boolean
}) {
  const [message, setMessage] = useState('')
  const cards = tab === 'pending' ? data.pending : tab === 'history' ? data.history : []
  const active = data.runs.find(run => ['queued', 'running'].includes(run.status) && run.workflowId === 'sentry-fix')
  const empty = tab === 'messages' ? ['Новых сообщений нет', 'Здесь появятся письма и сообщения из Telegram и Mattermost.'] :
    tab === 'history' ? ['История пуста', 'Принятые решения появятся здесь.'] :
    active ? ['Идёт разбор ошибки', active.event.title] :
      ['Нет запросов на одобрение', 'Здесь появятся изменения кода и черновики ответов, которые нужно проверить.']
  return <div className="inbox">
    <Card className="inbox-queue">
      <nav aria-label="Входящие">
        <a href="#/inbox" aria-current={tab === 'pending' ? 'page' : undefined}>Нужно ваше решение
          {data.pending.length > 0 && <Badge>{data.pending.length}</Badge>}
        </a>
        <a href="#/inbox/messages" aria-current={tab === 'messages' ? 'page' : undefined}>Сообщения</a>
        <a href="#/inbox/history" aria-current={tab === 'history' ? 'page' : undefined}>История</a>
      </nav>
      {message && <p className="inbox-notice" role="status">{message}</p>}
      {data.failed ? <p className="inbox-notice" role="alert">Не удалось загрузить «Входящие».</p> :
        data.loading ? <p className="inbox-notice">Загружаем…</p> :
          cards.length > 0 ? cards.map(item =>
            <ChangeCard key={item.id + '-' + item.version} item={item} onResult={setMessage} />) :
            <div className="empty">
              <div className="empty-art">{tab === 'messages' ? <MessagesSquare size={46} /> :
                active && tab === 'pending' ? <Clock size={44} /> : <InboxIcon size={48} filled />}</div>
              <h2>{empty[0]}</h2><p>{empty[1]}</p>
              {active && tab === 'pending' && <a href={runLink(active.id)}>Смотреть прогон</a>}
            </div>}
    </Card>
    <aside className="inbox-aside">
      {(data.runs.length > 0 || replay) && <Pulse runs={data.runs} pending={data.pending.length} />}
      {replay && <Sample />}
      <ConfigPanel summary />
    </aside>
  </div>
}
