import { useEffect, useRef, useState } from 'react'
import { Button, Field } from '@flow/design-system'
import { messageWatch,type CommRow, type PollableConnection, standardLimits, sameRevision, typedReference, watchSource, type SourceExample, type WatchAction, type WatchCondition, type WatchInput, type WatchView } from '@flow/shared'
import { X } from './icons'
import { CompanyWatchFields, companyTarget, draftOf } from './company-watch-fields'
import { actionLabels, watchSources } from './watch-data'

type Scenario = { label: string; target: string; condition: WatchCondition; sample: SourceExample; button: string }
export const scenarios: Scenario[] = [
  { label: 'Статус изменился на Done', target: 'PAY-241', condition: { event: 'issue.status', value: 'Done' },
    sample: { source: 'jira', action: 'done' }, button: 'Перевести в Done' },
  { label: 'Назначили Ивана', target: 'PAY-241', condition: { event: 'issue.assignee', value: 'ivan' },
    sample: { source: 'jira', action: 'assign' }, button: 'Назначить Ивана' },
  { label: 'Приоритет стал высоким', target: 'PAY-241', condition: { event: 'issue.field', field: 'priority', value: 'High' },
    sample: { source: 'jira', action: 'field' }, button: 'Повысить приоритет' },
  { label: 'Новый комментарий', target: 'PAY-241', condition: { event: 'issue.comment' },
    sample: { source: 'jira', action: 'comment' }, button: 'Добавить комментарий' },
  { label: 'Новая задача в результатах JQL', target: 'billing-open', condition: { event: 'jql.added' },
    sample: { source: 'jira', action: 'jql' }, button: 'Добавить задачу' },
  { label: 'Ответ в обсуждении MR', target: 'mr-17', condition: { event: 'mr.comment' },
    sample: { source: 'gitlab', action: 'reply' }, button: 'Получить ответ' },
  { label: 'MR одобрен', target: 'mr-17', condition: { event: 'mr.review', value: 'approved' },
    sample: { source: 'gitlab', action: 'approved' }, button: 'Одобрить тестовый MR' },
  { label: 'MR влит', target: 'mr-17', condition: { event: 'mr.review', value: 'merged' },
    sample: { source: 'gitlab', action: 'merged' }, button: 'Показать слияние' },
  { label: 'Сборка завершилась ошибкой', target: 'mr-17', condition: { event: 'pipeline.status', value: 'failed' },
    sample: { source: 'gitlab', action: 'failed' }, button: 'Показать сбой сборки' },
  { label: 'Ошибка повторилась', target: '241', condition: { event: 'issue.regression' },
    sample: { source: 'sentry', action: 'regression' }, button: 'Повторить ошибку' },
  { label: 'Выросла частота ошибки', target: '241', condition: { event: 'issue.frequency' },
    sample: { source: 'sentry', action: 'frequency' }, button: 'Увеличить частоту' },
]
export function scenarioFor(item: WatchView) {
  return scenarios.find(row => row.target === item.target && row.sample.source === item.source &&
    row.condition.event === item.condition.event && row.condition.value === item.condition.value &&
    row.condition.field === item.condition.field)
}
const localTime = (time: Date) => new Date(time.getTime() - time.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
type Destination = Extract<WatchAction, { kind: 'run' }>

export function WatchForm({ item, message, generation, finish, connections }: {
  /** Outside the test profile: the company systems whose objects can be watched. */
  connections?: readonly PollableConnection[]; item?: WatchView; message?:CommRow; generation: number; finish: (saved?: WatchView) => void
}) {
  const form = useRef<HTMLDialogElement>(null)
  const [scenario, choose] = useState(() => item ? scenarioFor(item) : scenarios[0])
  const [draft, setDraft] = useState(() => draftOf(item, connections ?? []))
  const company = connections && !message ? companyTarget(draft, connections) : undefined
  const [question, ask] = useState(item?.condition.meaning ?? '')
  const [expires, until] = useState(item ? localTime(new Date(item.expiresAt)) : '')
  const [repeat, recurring] = useState(item?.repeat ?? false)
  const [limits, configure] = useState(standardLimits)
  useEffect(() => {
    let fresh = true
    const stop = window.flow?.on('settings.changed', ({ group, patch }) => {
      if (group === 'watches' && patch.watchLimits) { fresh = false; configure(patch.watchLimits) }
    })
    window.flow?.settings.get('watches').then(value => {
      if (fresh && value.watchLimits) configure(value.watchLimits)
    }, () => { if (fresh) fail(true) })
    return () => { fresh = false; stop?.() }
  }, [])
  const [meaning, semantic] = useState(!!item?.condition.meaning)
  const [contains, match] = useState(item?.condition.contains ?? '')
  const [author, select] = useState(item?.condition.author ?? '')
  const [kind, setKind] = useState<WatchAction['kind']>(item?.action.kind ?? 'notify')
  const [expiry, onExpiry] = useState<WatchInput['onExpiry']>(item?.onExpiry ?? 'notify')
  const [targets, setTargets] = useState<Destination[]>([])
  const [target, change] = useState(item?.action.kind === 'run' ? item.action.id : '')
  const [failed, fail] = useState(false)
  const [saving, save] = useState(false)
  const [mention,onlyMention]=useState(item?.condition.event==='mattermost.mention')
  const matchLabel=message ? 'Указан срок или время' : 'Ответили про кэш'
  const comment = !!message || (connections ? ['comment', 'reply'].includes(draft.choice) : scenario?.condition.event.endsWith('.comment'))
  const filters = comment || (item && scenario === scenarioFor(item) && (item.condition.author || item.condition.contains))
  useEffect(() => {
    const dialog = form.current!
    dialog.showModal()
    let active = true
    const api = window.flow!
    void api.workflows.list().then(async rows => {
      const result = await Promise.all(rows.filter(row => row.state === 'active' && row.id !== 'sentry-fix').map(async row => {
        const { published } = await api.workflows.get(row.id)
        if (!published || published.graph.trigger.kind==='message') return
        const { revision, digest } = published
        return { kind: 'run' as const, id: row.id, version: { revision, digest } }
      }))
      if (active) setTargets(result.filter((value): value is Destination => !!value))
    }).catch(() => { if (active) fail(true) })
    return () => { active = false; dialog.close() }
  }, [])
  const destination = targets.find(row => row.id === target)
  async function submit() {
    if (saving || !(connections ? company : scenario) && !message || !window.flow) return
    save(true)
    fail(false)
    try {
      const condition = {
        ...(message ? mention ? {event:'mattermost.mention' as const} : messageWatch(message.channel,message.id).condition : company?.condition ?? scenario!.condition),
        ...(filters && author && { author: connections ? typedReference(author) ?? '' : author }), ...(filters && contains.trim() && { contains: contains.trim() }),
        ...(comment && meaning && { meaning: connections ? question.trim() : item?.condition.meaning ?? matchLabel }),
      }
      const action = kind === 'run' ? destination : { kind }
      if (!action) throw new Error('Missing target')
      const input = { condition, repeat, action, onExpiry: expiry, ...(expires && { expiresAt: new Date(expires).toISOString() }) }
      const result = item ? await window.flow.watches.update({ generation, id: item.id, patch: { revision: item.revision, ...input } }) :
        await window.flow.watches.create({ generation, ...message && {message:{id:message.id,version:message.version,digest:message.digest},
          runId:message.runId},input: { ...input, source: watchSource(condition.event), project: message?'messages':company?.project??'billing', target: message?.id??company?.target??scenario!.target } })
      finish(result)
    } catch { fail(true); save(false) }
  }
  return <dialog ref={form} className="watch-dialog" aria-labelledby="watch-title"
    onCancel={event => { event.preventDefault(); if (!saving) finish() }}>
    <form onSubmit={event => { event.preventDefault(); void submit() }}>
      <header><h2 id="watch-title">{item ? 'Изменить наблюдение' : 'Новое наблюдение'}</h2>
        <Button variant="icon" type="button" disabled={saving} aria-label="Закрыть" onClick={() => finish()}><X size={21} /></Button>
      </header>
      {message ? <>
        <strong>{watchSources[message.channel]} · {message.subject}</strong>
        <p>Новый ответ от {message.author} в этой беседе. Старые сообщения и правки пропускаются.</p>
        {message.channel==='mattermost' && <label className="watch-toggle">Только упоминания
          <input type="checkbox" className="flow-switch" role="switch" checked={mention} onChange={e=>onlyMention(e.target.checked)}/></label>}
      </> : connections ? <CompanyWatchFields connections={connections} draft={draft} locked={!!item}
        change={next => { setDraft(next); if (next.choice !== draft.choice) { semantic(false); select(''); match('') } }} /> : <>
      <label>Источник и объект
        <select className="flow-field" value={scenario?.target ?? ''} disabled={!!item} onChange={e => {
          choose(scenarios.find(s => s.target === e.target.value)); semantic(false); select(''); match('')
        }}>
          {!scenario && <option value="">Другой объект</option>}
          {scenarios.filter((s, i) => scenarios.findIndex(item => item.target === s.target) === i).map(s =>
            <option key={s.target} value={s.target}>{watchSources[s.sample.source]} · {s.target}</option>)}
        </select>
      </label>
      <label>Условие
        <select className="flow-field" value={scenario?.label ?? ''} onChange={e => {
          choose(scenarios.find(s => s.label === e.target.value)); semantic(false); select(''); match('')
        }}>{scenarios.filter(s => s.target === scenario?.target).map(s => <option key={s.label}>{s.label}</option>)}</select>
      </label>
      </>}
      {filters && <div className="watch-pair">
          {!message && connections && <label>Автор ответа<Field value={author} maxLength={80} placeholder="Любой автор" onChange={e => select(e.target.value)} /></label>}
          {!message && !connections && <label>Автор ответа<select className="flow-field" value={author} onChange={e => select(e.target.value)}>
            <option value="">Все, кроме меня</option><option value="ivan">Иван</option>
            {author && author !== 'ivan' && <option value={author}>{author}</option>}
          </select></label>}
          <label>Текст содержит<Field value={contains} maxLength={100} placeholder="Любой ответ" onChange={e => match(e.target.value)} /></label>
        </div>}
      {comment && <>
        <label className="watch-toggle">Проверка Codex{!connections && ' · ' + (item?.condition.meaning ?? matchLabel)}
          <input className="flow-switch" type="checkbox" role="switch" disabled={!limits.semantic && !meaning} checked={meaning} onChange={e => semantic(e.target.checked)} /></label>
        {connections && meaning && <label>О чём должен быть ответ<Field value={question} required maxLength={250}
          placeholder="Назван срок исправления" onChange={e => ask(e.target.value)} /></label>}
        <small>{!limits.semantic ? 'Проверка смысла выключена в настройках.' : connections ?
          'Codex читает текст комментария отдельно, без памяти, инструментов и кода, и решает, подходит ли он.' :
          'Только после точного совпадения. В тестовом режиме используется запись без памяти.'}</small>
      </>}
      <label>Действие при совпадении<select className="flow-field" value={kind}
        onChange={e => setKind(e.target.value as WatchAction['kind'])}>
        {Object.entries(actionLabels).filter(([key])=>key!=='escalate').map(([key, text]) => <option key={key} value={key}>{text}</option>)}
      </select></label>
      {kind === 'run' && <>
        <label>Согласованная версия
          <select className="flow-field" value={target} onChange={e => change(e.target.value)} required>
            <option value="">{targets.length ? 'Выберите процесс' : 'Нет доступных процессов'}</option>
            {targets.map(s => <option key={s.id} value={s.id}>{s.id} · версия {s.version.revision}</option>)}
          </select>
        </label>
        {item?.action.kind === 'run' && item.action.id === target && destination && !sameRevision(item.action.version, destination.version) &&
          <small>После сохранения будет выбрана новая версия процесса.</small>}
        <small>Для каждого запуска потребуется подтверждение во «Входящих».</small>
      </>}
      <div className="watch-pair">
        <label>Срок наблюдения<Field type="datetime-local" value={expires} required={!!item}
          min={localTime(new Date())} onChange={e => until(e.target.value)} /></label>
        <label>Если срок истёк<select className="flow-field" value={expiry} onChange={e => onExpiry(e.target.value as WatchInput['onExpiry'])}>
          <option value="notify">Уведомить</option><option value="draft">Создать черновик</option>
          {message && <option value="escalate">Эскалация во «Входящих»</option>}
        </select></label>
      </div>
      {!expires && <small>По умолчанию — {limits.days} дн.</small>}
      <label className="watch-toggle">Продолжить после срабатывания
        <input type="checkbox" className="flow-switch" role="switch" checked={repeat} onChange={e => recurring(e.target.checked)} /></label>
      {failed && <p role="alert">Не удалось сохранить. Проверьте срок, права, лимит и текущую версию.</p>}
      <footer><Button type="button" variant="text" disabled={saving} onClick={() => finish()}>Отмена</Button>
        <Button type="submit" variant="primary" disabled={saving || !(connections ? company : scenario) && !message || (kind === 'run' && !destination)}>
          {item ? 'Сохранить изменения' : 'Начать наблюдение'}</Button></footer>
    </form>
  </dialog>
}
