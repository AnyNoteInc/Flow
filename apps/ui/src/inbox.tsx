import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Badge, Button, Card, Chip } from '@flow/design-system'
import { CommentReview, ProposeComment, useCommentCards } from './comment-review'
import { ToolApproval, useToolCards } from './tool-review'
import { BrowserApproval, useBrowserCards } from './browser-review'
import { ComputerApproval, useComputerCards } from './computer-cards'
import { PushApproval, usePushCards } from './push-review'
import './repos.css'
import { MailReview, useMailCards } from './mail-review'
import { MemoryBatchReview, MemoryReview, useMemoryCards } from './memory-review'
import { useWatches, type WatchData } from './watch-data'
import { ObservedHitCard, ObservedProposalCard } from './observation-cards'
import { FollowIssue, ObservationCard, ObservationProposal } from './watch-inbox'
import { CommandReview } from './command-review'
import { Publication } from './publication'
import { TeamReview, useTeamCards } from './team-review'
import { binaryFiles, changedFiles, visible, testOutcome, eventCard, eventOperation, observedCard, observedOperation, type CommandCard, type PublicationCard, type InboxDecision, type InboxItem, type RunSummary, type Verification } from '@flow/shared'
import { Activity, ArrowRight, Check, CheckCircle2, CircleAlert, Clock, GitBranch, Inbox as InboxIcon, Logs,
  Monitor, SquarePen } from './icons'
import { ConfigPanel } from './config'
import { useCorrespondence } from './comm-data'
import { Conversations, ConversationLink } from './comm-screen'
import { Drafts } from './delivery'
import { Sample } from './sample'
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

// A comment Jira did not take stays with the person until it is sent or rejected.
const undecided = ({ status }: { status: string }) => ['pending', 'applying', 'failed'].includes(status)
export function useInbox(live = false) {
  const watches = useWatches()
  const conversations = useCorrespondence(watches.generation,watches,live)
  const tools = useToolCards(watches.generation)
  const browser = useBrowserCards(watches.generation)
  const programs = useComputerCards(watches.generation)
  const pushes = usePushCards(watches.generation)
  const comments = useCommentCards(watches.generation)
  const mail = useMailCards(watches.generation)
  const notes = useMemoryCards(watches.generation)
  const team = useTeamCards()
  const [loadedFor, setGeneration] = useState<number>()
  const [items, setItems] = useState<(InboxItem | PublicationCard | CommandCard)[]>([])
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(!!window.flow)
  const [runs, setRuns] = useState<RunSummary[]>([])
  const [scope,scopeRuns]=useState<string>()
  const [attempt, retry] = useState(0)
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let itemsSeq = 0
    let runsSeq = 0
    function refreshItems() {
      const token = ++itemsSeq
      Promise.all([api!.inbox.list(), api!.inbox.publications(), api!.inbox.commands()]).then(([regular, publications, commands]) => {
        if (token !== itemsSeq) return
        setGeneration(watches.generation)
        setItems([...regular, ...publications, ...commands].sort((a, b) => b.createdAt.localeCompare(a.createdAt)))
        setFailed(false)
        setLoading(false)
      }, () => { if (token === itemsSeq) { setFailed(true); setLoading(false) } })
    }
    function refreshRuns() {
      const token = ++runsSeq
      api!.runs.list().then(value => { if (token === runsSeq) { scopeRuns(conversations.runScope);setRuns(value) } },
        () => { if (token === runsSeq) setRuns([]) })
    }
    const stop = [api.on('inbox.command', refreshItems), api.on('inbox.publication', refreshItems), api.on('inbox.new', refreshItems), api.on('inbox.changed', refreshItems),
      api.on('runs.changed', refreshRuns)]
    refreshItems()
    refreshRuns()
    return () => { itemsSeq++; runsSeq++; stop.forEach(off => off()) }
  }, [watches.generation,conversations.runScope,attempt])
  const combined = [...(loadedFor === watches.generation ? items.filter(item => watches.generation !== undefined || !('runId' in item)) : []), ...tools, ...browser, ...programs, ...pushes, ...comments, ...mail, ...conversations.cards, ...notes.cards, ...watches.cards, ...watches.proposals].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  const all = [...[...new Map(combined.map(item => [item.id, item])).values()], ...team]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  return {
    conversations, watches, memoryError: notes.error, failed, reload: () => { setFailed(false); setLoading(true); retry(value => value + 1) }, runs:scope===conversations.runScope?runs:[], loading, pending: all.filter(undecided),
    history: all.filter(item => !undecided(item)),
  }
}
export type InboxData = ReturnType<typeof useInbox>

function Changes({ diff }: { diff: string }) {
  const [expanded, setExpanded] = useState(false)
  const all = diff.trimEnd().split('\n')
  const selected = all.filter(line => /^[+-]/.test(line) && !/^(---|\+\+\+)/.test(line))
  const lines = expanded ? all : selected.slice(0, 6)
  const files = changedFiles(diff)
  const binary = binaryFiles(diff)
  return <section className="patch" aria-label="Изменения в коде">
    <header>
      <span><GitBranch size={18} />{files[0] ?? 'Изменения'}{files.length > 1 && ' и ещё ' + (files.length - 1)}</span>
      <Button variant="text" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? 'Свернуть' : 'Весь дифф'}
      </Button>
    </header>
    <pre tabIndex={0} aria-label="Дифф"><code>{lines.map((line, index) =>
      <span key={index} data-change={line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : undefined}>
        {visible(line)}{'\n'}
      </span>)}</code></pre>
    {binary.length > 0 && <p className="decision-hint">Двоичные файлы, их содержимое здесь не видно: {binary.join(', ')}</p>}
  </section>
}

function Screenshot({ item, entry }: { item: InboxItem; entry: Verification['screenshots'][number] }) {
  const { id, version, digest } = item
  const dialog = useRef<HTMLDialogElement>(null)
  const anchor = useRef<HTMLDivElement>(null)
  const [url, setUrl] = useState<string>()
  const [error, setError] = useState(false)
  useLayoutEffect(() => {
    setUrl(undefined)
    setError(false)
    if (dialog.current?.open) dialog.current.close()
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

function ChangeCard({ item, onResult, watches }: { item: InboxItem; watches: WatchData; onResult: (message: string) => void }) {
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
        if (command.decision === 'approve') window.location.hash = runLink(item.runId)
        else onResult('Доступ отклонён. Проверка в браузере пропущена.')
        return
      }
      if (command.decision === 'approve' && content.target) window.location.hash = runLink(item.runId)
      onResult({ approve: 'Решение принято. Прогон продолжится.', edit: 'Черновик сохранён.',
        return: 'Комментарий передан разработчику.', reject: 'Изменения отклонены.' }[command.decision])
    } catch { setError(true) } finally { setBusy(false) }
  }
  const timestamp = new Date(item.createdAt)
  // Outside the test profile a card names no channel: the reply draft is not tied to a messenger yet.
  const company = content.kind === 'change' && !!content.target && !content.target.channel
  const tests = content.kind === 'change' ? testOutcome(content.tests) : undefined
  const draftTitle = company ? 'Черновик ответа' : 'Черновик ответа в Mattermost'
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
      <details className="decision-report" open={tests !== 'passed' || undefined}>
        <summary>
          {tests === 'passed' ? <Chip><Check size={18} />{company ? 'Тесты пройдены' : `Тесты ${content.tests.length} из ${content.tests.length}`}</Chip> :
            <Chip className="attention"><CircleAlert size={18} />{tests === 'failed' ? 'Тесты не пройдены' : 'Тесты не запускались'}</Chip>}
          <Chip><Check size={18} />Ревью пройдено</Chip>
          <span>Отчёт</span>
        </summary>
        <ul>{content.tests.map((test, index) => <li key={index}>{test}</li>)}</ul>
        <p>{content.review}</p>
        {content.proof && <p>Круг {content.round} · <a href={'#/logs?thread=' + content.proof.author}>Тред автора</a>
          {' · '}<a href={'#/logs?thread=' + content.proof.reviewer}>Тред ревьюера</a>
          {' · '}<code title={content.proof.digest}>{content.proof.digest.slice(0, 12)}</code></p>}
      </details>
      <Changes diff={content.diff} />
      <div className="verification" data-mode={content.verification.mode}>
        <Monitor size={18} /><span>{content.verification.message}</span>
      </div>
      {content.verification.screenshots.length > 0 && <div className="evidence">
        {content.verification.screenshots.map(frame => <Screenshot key={frame.key} item={item} entry={frame} />)}
      </div>}
      {mode !== 'edit' && <div className="decision-draft">
        <header>
          <h3>{draftTitle}</h3>
          {active && !mode && <Button variant="text" disabled={busy}
            onClick={() => { setText(content.draft); setMode('edit') }}><SquarePen size={18} />Править</Button>}
        </header>
        <p>{content.draft}</p>
      </div>}
      {mode && <form className="decision-editor" onSubmit={event => {
        event.preventDefault()
        if (text.trim()) void decide({ ...base, decision: mode, patch: text.trim() })
      }}>
        <label>{mode === 'edit' ? draftTitle : 'Комментарий разработчику'}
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
      {content.launch && <>
        <dl className="decision-launch">
          {content.launch.setup && <><dt>Команда подготовки</dt><dd><code>{content.launch.setup}</code></dd></>}
          <dt>Команда запуска</dt><dd><code>{content.launch.command}</code></dd>
          <dt>Адрес</dt><dd><code>{content.launch.address}</code></dd>
        </dl>
        <p className="decision-hint">Приложение запустится из чистой копии проекта с этими изменениями, с вашими правами и без песочницы.
          Проверьте изменения перед разрешением.</p>
        <Changes diff={content.launch.diff} />
      </>}
      <p className="decision-hint">Разрешение действует один раз. Вы можете продолжить без этой проверки.</p>
    </>}
    {active && !mode && <>
      {content.kind === 'change' && (content.target ? <details className="decision-target">
        <summary>{content.round >= 3 && 'Лимит доработок достигнут. '}{content.target.channel ? <>После одобрения появятся тестовый MR
          в {content.target.repository} и черновик для #{content.target.channel}. Внешних отправок нет.</> : <>После одобрения «Поток» отправит эти файлы
          в GitLab, откроет MR в {content.target.repository} и подготовит черновик ответа.</>}</summary>
        <code>{content.target.branch} → {content.target.base}</code>
      </details> : <p className="decision-hint">Карточка старой версии. Создание MR недоступно.</p>)}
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
    <div className="run-links">
      {content.kind === 'change' && <FollowIssue key={watches.generation} project={content.project} issue={content.issue} runId={item.runId} data={watches} />}
      <a className="run-link" href={runLink(item.runId)}>Открыть прогон <ArrowRight size={16} /></a>
      <a className="run-link" href={runLink(item.runId) + '&tab=log'}><Logs size={18} />Журнал</a>
    </div>
  </article>
}

function Pulse({ runs, pending }: { runs: RunSummary[]; pending: number }) {
  const count = (status: RunSummary['status']) => runs.filter(run => run.status === status).length
  return <Card className="pulse">
    <header><h2><Activity size={22} />Прогоны</h2><a href="#/processes/runs">Открыть очередь <ArrowRight size={16} /></a></header>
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

export function Inbox({ tab, data, replay, itemId }: {
  itemId?: string
  tab: 'pending' | 'messages' | 'history'; data: InboxData; replay: boolean
}) {
  const [message, setMessage] = useState('')
  const queue = tab === 'pending' ? data.pending : tab === 'history' ? data.history : []
  const cards = itemId ? [...data.pending, ...data.history].filter(card => card.id === itemId) : queue
  const active = data.runs.find(run => ['queued', 'running'].includes(run.status) && run.workflowId === 'sentry-fix')
  const empty = tab === 'history' ? ['История пуста', 'Принятые решения появятся здесь.'] :
    active ? ['Идёт разбор ошибки', active.event.title] :
      ['Нет запросов на одобрение', 'Здесь появятся изменения кода и черновики ответов, которые нужно проверить.']
  return <div className={tab === 'messages' ? 'inbox inbox-messages' : 'inbox'}>
    <Card className="inbox-queue">
      <nav aria-label="Входящие">
        <a href="#/inbox" aria-current={tab === 'pending' ? 'page' : undefined}>Нужно ваше решение
          {data.pending.length > 0 && <Badge>{data.pending.length}</Badge>}
        </a>
        <a href="#/inbox/messages" aria-label="Сообщения" aria-current={tab === 'messages' ? 'page' : undefined}>Сообщения
          {!!data.conversations.list?.pending && <Badge>{data.conversations.list.pending}</Badge>}
        </a>
        <a href="#/inbox/history" aria-current={tab === 'history' ? 'page' : undefined}>История</a>
      </nav>
      {itemId && tab !== 'messages' && <p className="inbox-notice"><a href="#/inbox">Все запросы</a></p>}
      {message && <p className="inbox-notice" role="status">{message}</p>}
      {data.memoryError && <p className="inbox-notice" role="status">Предложения памяти недоступны для этого профиля.</p>}
      {data.failed ? <p className="inbox-notice" role="alert">Не удалось загрузить «Входящие». <Button variant="text" onClick={data.reload}>Повторить</Button></p> :
        data.loading ? <p className="inbox-notice">Загружаем…</p> :
          tab === 'messages' ? <>
            {(replay || !!data.conversations.accounts.length) && <Conversations key={'conversations-' + data.conversations.generation} data={data.conversations} selected={itemId} />}
            <Drafts key={'drafts-' + data.watches.generation} quiet={replay || !!data.conversations.accounts.length} conversations={data.conversations}
              action={!replay && data.watches.generation !== undefined ? runId => <ProposeComment runId={runId} generation={data.watches.generation!} /> : undefined} />
          </> : cards.length > 0 ? cards.map(item => 'comm' in item ?
            <ConversationLink key={item.id} row={item.comm} data={data.watches} live={data.conversations.live}/> : 'comment' in item ?
            <CommentReview key={item.id + '-' + item.version} card={item} generation={data.watches.generation!} onResult={setMessage} /> : 'toolRequest' in item ?
            <ToolApproval key={item.id} card={item} generation={data.watches.generation!} onResult={setMessage} /> : 'browserRequest' in item ?
            <BrowserApproval key={item.id} card={item} generation={data.watches.generation!} onResult={setMessage} /> : 'computerRequest' in item ?
            <ComputerApproval key={item.id} card={item} generation={data.watches.generation!} onResult={setMessage} /> : 'push' in item ?
            <PushApproval key={item.id + '-' + item.version} card={item} generation={data.watches.generation!} onResult={setMessage} /> :
            'items' in item ?
            <MemoryBatchReview key={item.id + '-' + item.version} generation={data.watches.generation!} card={item} onResult={setMessage} /> :
            'mail' in item ?
            <MailReview key={item.id + '-' + item.version} generation={data.watches.generation!} card={item} onResult={setMessage} /> :
            'fileRevision' in item ?
            <MemoryReview key={item.id + '-' + item.version} generation={data.watches.generation!} card={item} onResult={setMessage} /> :
            'proposal' in item ?
            observedOperation(item.proposal.operation) ?
            <ObservedProposalCard key={item.id + '-' + item.version} generation={data.watches.generation!} item={item} operation={item.proposal.operation} onResult={setMessage} /> :
            eventOperation(item.proposal.operation) &&
            <ObservationProposal rows={data.conversations.rows} key={item.id + '-' + item.version} generation={data.watches.generation!} item={item} operation={item.proposal.operation} onResult={setMessage} /> :
            'hit' in item ?
            observedCard(item) ?
            <ObservedHitCard key={item.id + '-' + item.version} generation={data.watches.generation!} item={item} onResult={setMessage} /> :
            eventCard(item) &&
            <ObservationCard conversation={data.conversations.rows.find(row=>row.id===item.hit.target)} watches={data.watches} key={item.id + '-' + item.version} generation={data.watches.generation!} item={item} onResult={setMessage} /> :
            'location' in item ?
            <TeamReview key={'team-' + item.server + '-' + item.id + '-' + item.version} item={item} onResult={setMessage} /> :
            'runId' in item ?
            <ChangeCard watches={data.watches} key={item.id + '-' + item.version} item={item} onResult={setMessage} /> :
              'command' in item ? <CommandReview key={item.id + '-' + item.version} item={item} onResult={setMessage} /> :
              <Publication key={item.id + '-' + item.version} item={item} onResult={setMessage} />) :
            itemId ? <p className="inbox-notice">Запрос не ожидает решения. <a href="#/inbox/history">Открыть историю</a></p> :
            <div className="empty">
              <div className="empty-art">{active && tab === 'pending' ? <Clock size={44} /> : <InboxIcon size={48} filled />}</div>
              <h2>{empty[0]}</h2><p>{empty[1]}</p>
              {active && tab === 'pending' && <a href={runLink(active.id)}>Смотреть прогон</a>}
            </div>}
    </Card>
    {tab !== 'messages' && <aside className="inbox-aside">
      {(data.runs.length > 0 || replay) && <Pulse runs={data.runs} pending={data.pending.length} />}
      {replay && <Sample />}
      <ConfigPanel summary />
    </aside>}
  </div>
}
