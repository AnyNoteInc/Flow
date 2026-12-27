import { useEffect, useState } from 'react'
import { Button, Chip, Textarea } from '@flow/design-system'
import type { MemoryBatchCard, MemoryBatchDecision, MemoryCard, MemoryDecision, MemoryOutcome, SuggestMemory } from '@flow/shared'
import { X } from './icons'
import { areaName, failure, lastDay, refusals, sourceOf, useMemoryAreas } from './memory-data'
import './memory.css'

export const memoryFeedback: Record<MemoryOutcome, string> = {
  pending: 'Проверьте заметку во «Входящих».', accepted: 'Заметка сохранена.', rejected: 'Заметка не сохранена.',
  duplicate: 'Заметка уже есть или была рассмотрена.', conflict: 'Файл изменился. Сверьте заметку ещё раз.',
  closed: 'Репозиторий этого процесса закрыт для Codex, поэтому заметки о нём не сохраняются.',
  text: refusals.text, long: refusals.long, secret: refusals.secret, file: refusals.file,
}
/** After these the card waits on: the reason belongs on it. */
const refused: MemoryOutcome[] = ['duplicate', 'text', 'long', 'secret', 'file']
/** What waits for the person's word: single notes of processes and whole summaries of the chat. */
export function useMemoryCards(generation?: number) {
  const [data, set] = useState<{ generation: number; cards: (MemoryCard | MemoryBatchCard)[]; error?: boolean }>()
  useEffect(() => {
    const api = window.flow
    if (generation === undefined || !api) return
    const session = generation
    let serial = 0
    function refresh() {
      const current = ++serial
      void Promise.all([api!.inbox.memory({ generation: session }), api!.inbox.memoryBatches({ generation: session })]).then(([cards, batches]) => {
        if (current === serial) set({ generation: session, cards: [...cards, ...batches].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) })
      }, () => { if (current === serial) set({ generation: session, cards: [], error: true }) })
    }
    const off = [api.on('memory.changed', refresh), api.on('comms.changed',refresh),api.on('comms.status',refresh), api.on('settings.accessChanged', refresh)]
    refresh()
    return () => { serial++; off.forEach(stop => stop()) }
  }, [generation])
  return data && generation === data.generation ? data : { cards: [] as (MemoryCard | MemoryBatchCard)[], error: false }
}

export function Remember({ origin, text, generation }: {
  origin: SuggestMemory['origin']; text: string; generation?: number
}) {
  const [busy, setBusy] = useState(false)
  const [message, set] = useState('')
  async function send() {
    if (busy || !window.flow) return
    setBusy(true)
    try {
      const id = generation ?? (await window.flow.chat.state('main')).generation
      const result = await window.flow.memory.suggest({ generation: id, origin, text: text.trim().replace(/\s+/g, ' ') })
      set(memoryFeedback[result])
    } catch { set('Не удалось предложить заметку. Проверьте текст и доступ.') }
    finally { setBusy(false) }
  }
  return <span className="remember-action">
    <Button variant="text" onClick={() => void send()} disabled={busy}>Запомнить</Button>
    {message && <span role="status">{message}</span>}
  </span>
}

const authors = { engine: 'Проверка движка', cleanup: 'Уборка памяти' } as Record<string, string | undefined>
/** Who proposes the text and where from. `here`: the card stands in the very session it comes from. */
function Origin({ source, by, here }: Pick<MemoryCard['proposal'], 'source' | 'by'> & { here?: boolean }) {
  const { label, href } = sourceOf(source), outside = source.external === 'yes'
  const place = href ? <a href={href}>{label}</a> : label
  if (here) return outside && <p className="decision-hint">Текст пришёл извне, проверьте его.</p>
  return <p className="decision-hint">{by === 'user' ? source.id === 'manual' ? 'Вы' : <>Вы, {place}</> : by === 'chat' ? <>Агент {place}</> :
    <>{authors[by] ?? 'Агент процесса'} · {place}</>}{outside && ' · текст пришёл извне, проверьте его'}</p>
}

export function MemoryReview({ card, generation, onResult }: {
  card: MemoryCard; generation: number; onResult: (message: string) => void
}) {
  const { id, status, proposal, target } = card
  const { areas } = useMemoryAreas(generation)
  const [text, setText] = useState(proposal.text)
  const [editing, edit] = useState(false)
  const [busy, lock] = useState(false)
  const [problem, tell] = useState<string>()
  const forget = target?.operation === 'forget'
  const changed = text.trim() !== proposal.text
  async function decide(decision: 'approve' | 'reject') {
    const inbox = window.flow?.inbox
    if (!inbox || busy) return
    lock(true)
    tell(undefined)
    const answer = ({ version, digest }: MemoryCard, decision: MemoryDecision['decision'], text?: string) =>
      inbox.decideMemory({ generation, input: { id, version, digest, decision, text } })
    try {
      let next: MemoryCard | undefined = card
      if (decision === 'approve' && editing && changed) {
        // The core keeps the edited text as a new version of the card. The person has already said to save it.
        const result = await answer(card, 'edit', text)
        if (refused.includes(result)) return tell(memoryFeedback[result])
        next = result === 'pending' ? (await inbox.memory({ generation })).find(item => item.id === id) : undefined
        if (!next) return onResult(memoryFeedback.conflict)
      }
      const result = await answer(next, decision)
      if (refused.includes(result)) return tell(memoryFeedback[result])
      onResult(target && result === 'accepted' ? next.target?.operation === 'forget' ? 'Заметка забыта.' : 'Заметка исправлена.' :
        target && result === 'rejected' ? 'Заметка осталась.' : memoryFeedback[result])
    } catch { tell(failure) }
    finally { lock(false) }
  }
  return <article className="decision-card" aria-label="Предложение памяти">
    <header className="decision-source">
      <Chip>Память</Chip><span>{areaName(proposal.scope, areas?.state === 'ready' ? areas.areas : [])}</span>
    </header>
    <h2>{forget ? target.issue === 'duplicate' ? 'Оставить одну заметку?' : 'Забыть заметку?' : target ? 'Исправить заметку?' : 'Запомнить?'}</h2>
    <p>{card.reason}</p>
    <div className="decision-draft">
      {target?.keep && <p>Останется: {target.keep.text}</p>}
      {target && <p><del>{target.before}</del> <a href={'#/memory?id=' + target.id}>Открыть заметку</a></p>}
      {editing ? <Textarea aria-label="Текст заметки" value={text} onChange={event => setText(event.target.value)} /> :
        !forget && <p>{proposal.text}</p>}
    </div>
    {!target && <Origin {...proposal} />}
    {problem && <p role="alert">{problem}</p>}
    <footer>
      <Button variant="primary" disabled={busy || (editing && (!text.trim() || (forget && !changed)))} onClick={() => void decide('approve')}>
        {forget && !editing ? 'Забыть' : 'Сохранить'}</Button>
      {status === 'pending' && <>
        <Button disabled={busy} onClick={() => { edit(!editing); setText(proposal.text); tell(undefined) }}>{editing ? 'Вернуть как было' : 'Исправить'}</Button>
        <Button variant="text" disabled={busy} onClick={() => void decide('reject')}>{forget ? 'Оставить' : 'Не сохранять'}</Button>
      </>}
    </footer>
  </article>
}

/** S8-09: everything one `memory_save` brought. The person reads it once and decides once, here or on the card in the chat. */
export function MemoryBatchReview({ card, generation, onResult, here }: {
  card: MemoryBatchCard; generation: number; onResult: (message: string) => void; here?: boolean
}) {
  const { id, version, digest, status, title, source, by, expiresAt } = card
  const [items, change] = useState(card.items)
  const [editing, edit] = useState(false)
  const [busy, lock] = useState(false)
  const [problem, tell] = useState<{ item?: string; text: string }>()
  async function decide(decision: MemoryBatchDecision['decision']) {
    if (!window.flow || busy) return
    lock(true)
    tell(undefined)
    try {
      const result = await window.flow.inbox.decideMemoryBatch({ generation, input: { id, version, digest, decision,
        ...(decision === 'approve' && editing && { items }) } })
      if (!result.ok) return tell({ item: result.item, text: refusals[result.reason] })
      onResult(result.outcome === 'saved' ? 'Сохранено в дело «' + title + '», заметок: ' + items.length + '.' : 'Заметки не сохранены.')
    } catch { tell({ text: failure }) }
    finally { lock(false) }
  }
  const wrong = (item: string) => problem?.item === item ? problem.text : undefined
  return <article className="decision-card" aria-label="Заметки из чата">
    <header className="decision-source"><Chip>Память</Chip><span>{items.length === 1 ? 'Одна заметка' : 'Заметок: ' + items.length}</span></header>
    <h2>Сохранить в дело «{title}»?</h2>
    {editing ? <ul className="note-edit">{items.map(({ id: item, text }, index) => <li key={item}>
      <Textarea aria-label={'Заметка ' + (index + 1)} rows={2} value={text} aria-invalid={!!wrong(item)}
        onChange={event => change(items.map(row => row.id === item ? { ...row, text: event.target.value } : row))} />
      <Button variant="icon" aria-label={'Убрать заметку ' + (index + 1)} title="Убрать" disabled={busy || items.length === 1}
        onClick={() => change(items.filter(row => row.id !== item))}><X size={20} /></Button>
      {wrong(item) && <p role="alert">{wrong(item)}</p>}
    </li>)}</ul> : <ol className="decision-list" tabIndex={0} aria-label="Что будет сохранено">{items.map(({ id: item, text }) => <li key={item}>{text}
      {wrong(item) && <p role="alert">{wrong(item)}</p>}</li>)}</ol>}
    <Origin source={source} by={by} here={here} />
    {expiresAt && <p className="decision-hint">Помнить до {lastDay(expiresAt)}</p>}
    {problem && !items.some(row => row.id === problem.item) && <p role="alert">{problem.text}</p>}
    <footer>
      <Button variant="primary" disabled={busy || items.some(row => !row.text.trim())} onClick={() => void decide('approve')}>Сохранить</Button>
      {status === 'pending' && (editing ? <Button disabled={busy} onClick={() => { change(card.items); edit(false); tell(undefined) }}>Вернуть как было</Button> :
        <Button disabled={busy} onClick={() => edit(true)}>Исправить</Button>)}
      {status === 'pending' && <Button variant="text" disabled={busy} onClick={() => void decide('reject')}>Не сохранять</Button>}
    </footer>
  </article>
}
