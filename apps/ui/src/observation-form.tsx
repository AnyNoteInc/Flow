import { useEffect, useRef, useState } from 'react'
import { Button, Field, Notice, Option, Row, Select, Switch } from '@flow/design-system'
import {
  observationInput, observationPace, observationTitle, subjectText, type ObservationAction, type ObservationRule, type ObservationSubject, type ObservationView,
} from '@flow/shared'
import { SubjectField, type FoundSubject } from './observation-subject'
import { PaceField, RuleField, usePerimeter, useWatchLimits } from './observation-rule'
import { observedKinds, refusalText, shortDate } from './observation-text'

type Run = Extract<ObservationAction, { kind: 'run' }> & { name: string }
/** Published processes that may start on a card; one that waits for a message may not. */
function useProcesses() {
  const [items, set] = useState<Run[]>([])
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let live = true
    void api.workflows.list().then(rows => Promise.all(rows.filter(row => row.state === 'active').map(async row => {
      const { published } = await api.workflows.get(row.id).catch(() => ({ published: undefined }))
      if (!published || published.graph.trigger.kind === 'message') return []
      const { revision, digest } = published
      return [{ kind: 'run' as const, id: row.id, version: { revision, digest }, name: published.graph.name }]
    }))).then(found => { if (live) set(found.flat()) }, () => {})
    return () => { live = false }
  }, [])
  return items
}

/** What the person had chosen when they left, for example to sign in on the site. */
let unfinished: { subject: ObservationSubject; rule?: ObservationRule } | undefined
export const hasUnfinished = () => !!unfinished

const localDay = (time: number) => { const date = new Date(time); return new Date(time - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 10) }
/** The end of the chosen day, as the person means it. */
const endOf = (day: string) => new Date(day + 'T23:59:00').toISOString()
const days = (count: number) => ({ 1: 'Один день', 7: 'Неделя', 14: 'Две недели', 30: 'Месяц', 90: 'Три месяца', 365: 'Год' }[count] ??
  count + ' ' + { one: 'день', few: 'дня', many: 'дней', other: 'дня', zero: 'дней', two: 'дня' }[new Intl.PluralRules('ru').select(count)])

/** A new observation, or changes to a saved one: what it follows stays, everything else may change. */
export function ObservationForm({ generation, item, done, cancel }: {
  generation: number; item?: ObservationView; done: (saved: ObservationView) => void; cancel?: () => void
}) {
  const [subject, choose] = useState<ObservationSubject | undefined>(() => item?.subject ?? unfinished?.subject)
  const [found, setFound] = useState<FoundSubject>()
  const [rule, setRule] = useState<ObservationRule | undefined>(() => item?.rule ?? unfinished?.rule)
  const [pace, setPace] = useState<number | undefined>(item?.everyMinutes)
  const [title, name] = useState<string | undefined>(item?.title)
  const [repeat, again] = useState(item?.repeat ?? false)
  const [term, setTerm] = useState(item ? 'keep' : 'default')
  const [day, setDay] = useState('')
  const [target, setTarget] = useState(item?.action.kind === 'run' ? item.action.id : '')
  const [problem, setProblem] = useState<string>()
  const [saving, save] = useState(false)
  const processes = useProcesses()
  const limits = useWatchLimits()
  const closed = usePerimeter(generation, subject)
  const saved = useRef(false)
  const kept = useRef({ subject, rule })
  kept.current = { subject, rule }
  useEffect(() => {
    if (item) return
    return () => { unfinished = !saved.current && kept.current.subject ? { subject: kept.current.subject, rule: kept.current.rule } : undefined }
  }, [item])

  const offered = title ?? (found?.title || (subject ? subjectText(subject) : '')).replace(/\s+/g, ' ').slice(0, 120).trim()
  const every = subject && Math.max(pace ?? observationPace(subject).usual, observationPace(subject).minimum)
  const version = item?.action.kind === 'run' && item.action.id === target ? item.action : undefined
  const action: ObservationAction | undefined = !target ? { kind: 'notify' } : (({ id, version }: Run) => ({ kind: 'run' as const, id, version }))(processes.find(row => row.id === target) ?? { name: '', ...version! })
  const expiresAt = term === 'keep' ? undefined : term === 'date' ? day && endOf(day) : term === 'default' ? undefined : new Date(Date.now() + Number(term) * 86_400_000).toISOString()
  const named = observationTitle.safeParse(offered.trim())
  const ready = !!item || !!subject && !!found
  const missing = !ready ? undefined : !rule ? 'Допишите условие.' : !named.success ? 'Дайте название без паролей и ключей.' :
    term === 'date' && !day ? 'Выберите день.' : undefined

  async function submit() {
    if (saving || !subject || !rule || !every || missing || !window.flow) return
    const fields = { title: offered.trim(), rule, everyMinutes: every, repeat, action: action!, ...(expiresAt && { expiresAt }) }
    const input = observationInput.safeParse({ version: 2, subject, ...fields })
    if (!input.success) return setProblem('Такое условие здесь проверить нельзя. Выберите другое.')
    save(true); setProblem(undefined)
    try {
      const result = item ? await window.flow.watches.change({ generation, id: item.id, patch: { revision: item.revision, ...fields } }) :
        await window.flow.watches.observe({ generation, input: input.data })
      if (result.ok) { saved.current = true; return done(result.item) }
      setProblem(refusalText[result.reason])
    } catch { setProblem('Не удалось сохранить. Повторите попытку.') }
    save(false)
  }
  return <form className="observe-form" aria-label={item ? 'Изменить наблюдение' : 'Новое наблюдение'} onSubmit={event => { event.preventDefault(); void submit() }}>
    <h2>{item ? 'Изменить наблюдение' : 'За чем следить?'}</h2>
    {item ? <p className="observe-address">{observedKinds[item.subject.kind]} · {subjectText(item.subject)}</p> :
      <SubjectField generation={generation} value={subject} autoFocus readNow onChange={(next, reading) => {
        if (JSON.stringify(next) !== JSON.stringify(kept.current.subject)) { setRule(undefined); setPace(undefined); name(undefined) }
        choose(next); setFound(reading); setProblem(undefined)
      }} />}
    {!item && !subject && <p className="observe-note">Запрос или задача в GitHub, GitLab и Jira, график Grafana, любая страница, файл или программа. Когда условие выполнится, карточка придёт во «Входящие».</p>}
    {ready && subject && <div className="observe-fields">
      <RuleField key={JSON.stringify(subject)} generation={generation} subject={subject} found={found} value={rule} onChange={setRule} />
      <PaceField subject={subject} value={every!} onChange={setPace} />
      <Row label="До какого времени">
        <Select aria-label="До какого времени" value={term} onChange={setTerm}>
          {item && <Option value="keep">До {shortDate(item.expiresAt)}</Option>}
          {!item && <Option value="default">{days(limits.days)}</Option>}
          {[1, 7, 14, 30, 90, 365].filter(count => item || count !== limits.days).map(count => <Option key={count} value={count}>{days(count)}</Option>)}
          <Option value="date">До дня…</Option>
        </Select>
        {term === 'date' && <Field type="date" aria-label="Последний день" value={day} min={localDay(Date.now())} onChange={event => setDay(event.target.value)} />}
      </Row>
      <Row label="Что сделать" hint={target ? 'Процесс начнётся, когда вы разрешите запуск на карточке.' +
        (closed ? ' Код этого репозитория не покидает компьютер, поэтому процесс узнает только, что изменение было.' : '') : undefined}>
        <Select aria-label="Что сделать" value={target} onChange={setTarget}>
          <Option value="">Показать карточку</Option>
          {processes.map(row => <Option key={row.id} value={row.id}>Предложить процесс «{row.name}»</Option>)}
          {version && !processes.some(row => row.id === target) && <Option value={target}>Процесс {target}, не опубликован</Option>}
        </Select>
      </Row>
      <details className="observe-more" open={named.success ? undefined : true}><summary>Название и повтор</summary>
        <Row label="Название"><Field aria-label="Название" value={offered} maxLength={120} onChange={event => name(event.target.value)} /></Row>
        <Switch label="Следить дальше после первого раза" checked={repeat} onChange={again} />
      </details>
    </div>}
    {problem && <Notice kind="error">{problem}</Notice>}
    {(ready || cancel) && <footer>
      {ready && <Button type="submit" variant="primary" disabled={saving || !!missing}>{item ? 'Сохранить' : 'Следить'}</Button>}
      {cancel && <Button variant="text" disabled={saving} onClick={cancel}>Отмена</Button>}
      {missing && <small role="status">{missing}</small>}
    </footer>}
  </form>
}
