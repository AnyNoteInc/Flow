import { useEffect, useState } from 'react'
import { Button, Chip } from '@flow/design-system'
import type { MemoryCard, MemoryDecision, MemoryScope, MemoryProposal, SuggestMemory } from '@flow/shared'

const scopes = { user: 'Мои предпочтения', people: 'Люди и каналы', agent: 'Роль', repo: 'Репозиторий',
  workflow: 'Процесс', team: 'Команда', topic: 'Дело' }
export const scopeLabel = (area: MemoryScope) => scopes[area.kind] + ('key' in area ? ' · ' + area.key : '')
export const memoryFeedback = {
  pending: 'Проверьте предложение во «Входящих».', accepted: 'Заметка сохранена.',
  rejected: 'Предложение отклонено.', draft: 'Подготовлен черновик MR.',
  duplicate: 'Заметка уже есть или была рассмотрена.', conflict: 'Файл изменился. Сверьте предложение ещё раз.',
  closed: 'Репозиторий этого процесса закрыт для Codex, поэтому заметки о нём не сохраняются.',
}
export function useMemoryCards(generation?: number) {
  const [data, set] = useState<{ generation: number; cards: MemoryCard[]; drafts: MemoryProposal[]; error?: boolean }>()
  useEffect(() => {
    const api = window.flow
    if (generation === undefined || !api) return
    const session = generation
    let serial = 0
    function refresh() {
      const current = ++serial
      void Promise.all([api!.inbox.memory({ generation: session }), api!.inbox.memoryDrafts({ generation: session })]).then(([cards, drafts]) => {
        if (current === serial) set({ generation: session, cards, drafts })
      }, () => { if (current === serial) set({ generation: session, cards: [], drafts: [], error: true }) })
    }
    const off = [api.on('memory.changed', refresh), api.on('comms.changed',refresh),api.on('comms.status',refresh), api.on('settings.accessChanged', refresh)]
    refresh()
    return () => { serial++; off.forEach(stop => stop()) }
  }, [generation])
  return data && generation === data.generation ? data : { cards: [] as MemoryCard[], drafts: [] as MemoryProposal[], error: false }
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

export function MemoryReview({ card, generation, onResult }: {
  card: MemoryCard; generation: number; onResult: (message: string) => void
}) {
  const { id, version, digest, status, proposal, target } = card
  const { scope, source } = proposal
  const [text, setText] = useState(proposal.text)
  const [editing, edit] = useState(false)
  const [busy, lock] = useState(false)
  const [error, fail] = useState(false)
  async function decide(decision: MemoryDecision['decision']) {
    if (!window.flow || busy) return
    lock(true)
    fail(false)
    try {
      const result = await window.flow.inbox.decideMemory({ generation, input: {
        id, version, digest, decision, ...(decision === 'edit' && { text: text.trim() }),
      } })
      onResult(memoryFeedback[result])
    } catch { fail(true) }
    finally { lock(false) }
  }
  return <article className="decision-card" aria-label="Предложение памяти">
    <header className="decision-source">
      <Chip>{target ? 'Уборка памяти' : 'Память процессов'}</Chip><span>{scopeLabel(scope)}</span><span>Версия {version}</span>
    </header>
    <h2>{target?.operation === 'forget' ? target.issue === 'duplicate' ? 'Оставить одну запись?' : 'Забыть запись?' :
      target ? 'Исправить запись?' : 'Запомнить?'}</h2>
    <p>{card.reason}</p>
    <div className="decision-draft">
      {target?.keep && <p>Останется · {target.keep.text}</p>}
      {target && <p><del>{target.before}</del> · <a href={'#/memory?id=' + target.id}>Открыть запись</a></p>}
      {editing ? <textarea aria-label="Текст заметки" rows={3} maxLength={1200} value={text}
        onChange={event => setText(event.target.value)} /> :
        target?.operation !== 'forget' && <p>+ {proposal.text}</p>}
    </div>
    <p className="decision-hint">{source.external !== 'no' && 'Требуется личная проверка. '}
      {proposal.by === 'engine' ? 'Предложила локальная проверка' : proposal.by === 'user' ? 'Предложили вы' : 'Предложил агент ' + proposal.by}
      {' · '}{source.kind==='message'? <a href={'#/inbox/messages?item='+source.id}>Правка ответа в беседе</a> :
        (['step', 'log', 'run'].includes(source.kind) || (source.kind === 'chat' && !['manual', 'personal'].includes(source.id))) ?
        <a href={'#/processes?run=' + source.id + (source.step ? '&step=' + source.step : source.seq ? '&tab=log' : '')}>Прогон {source.id.slice(0, 8)}</a> :
        source.kind === 'cleanup' ? 'Проверка заметок' : source.kind === 'mail' ? 'Учебная почта' : source.id === 'personal' ? 'Память Codex' : source.id === 'manual' ? 'Вручную' : 'Источник · ' + source.id}</p>
    {error && <p role="alert">Проверьте текст заметки и версию файла. Изменение не подтверждено.</p>}
    <footer>
      {editing ? <>
        <Button variant="primary" disabled={busy || !text.trim()} onClick={() => void decide('edit')}>Обновить предложение</Button>
        <Button disabled={busy} onClick={() => { edit(false); setText(proposal.text) }}>Отмена</Button>
      </> : <>
        <Button variant="primary" disabled={busy} onClick={() => void decide('approve')}>
          {status === 'applying' ? 'Проверить запись' : scope.kind === 'team' ? 'Подготовить MR' :
            target?.operation === 'forget' ? 'Забыть' : 'Принять заметку'}
        </Button>
        {status === 'pending' && <>
          <Button disabled={busy} onClick={() => edit(true)}>Исправить</Button>
          <Button variant="text" disabled={busy} onClick={() => void decide('reject')}>Отклонить</Button>
        </>}
      </>}
    </footer>
  </article>
}
