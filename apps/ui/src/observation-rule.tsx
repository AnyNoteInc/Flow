import { useEffect, useMemo, useState } from 'react'
import { Field, Notice, Option, Row, Select } from '@flow/design-system'
import { factText, observationPace, observationRule, standardLimits, type ObservationRule, type ObservationSubject, type WatchLimits } from '@flow/shared'
import type { FoundSubject } from './observation-subject'
import { choiceOf, paceText, ruleChoices, seriesNames, typedNumber, type RuleChoice } from './observation-text'

/** The person's limits for observations, kept up to date. */
export function useWatchLimits(): WatchLimits {
  const [limits, set] = useState<WatchLimits>(standardLimits)
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let initial = true
    const stop = api.on('settings.changed', ({ group, patch }) => { if (group === 'watches' && patch.watchLimits) { initial = false; set(patch.watchLimits) } })
    api.settings.get('watches').then(value => { if (initial && value.watchLimits) set(value.watchLimits) }, () => {})
    return () => { initial = false; stop() }
  }, [])
  return limits
}

type Draft = { choice?: string; text: string; after: string; op: 'above' | 'below'; value: string }
function draftOf(rule: ObservationRule | undefined, choices: readonly RuleChoice[]): Draft {
  const empty: Draft = { choice: rule && choiceOf(rule, choices), text: '', after: '', op: 'above', value: '' }
  switch (rule?.kind) {
    case 'contains': case 'words': return { ...empty, text: rule.text }
    case 'status': return { ...empty, text: rule.is }
    case 'number': return { ...empty, after: rule.after ?? '', op: rule.op, value: String(rule.value).replace('.', ',') }
    default: return empty
  }
}
function ruleOf(draft: Draft, choices: readonly RuleChoice[]): ObservationRule | undefined {
  const choice = choices.find(item => item.id === draft.choice), text = draft.text.trim()
  if (!choice || choice.rule) return choice?.rule
  const after = draft.after.trim()
  const made = choice.ask === 'number' ? { kind: 'number', op: draft.op, value: typedNumber(draft.value), ...(after && { after }) } :
    choice.ask === 'words' ? { kind: 'words', text } : choice.ask === 'status' ? { kind: 'status', fact: 'status', is: text } :
    { kind: 'contains', text, ...(choice.ask === 'gone' && { gone: true }) }
  return observationRule.safeParse(made).data
}

/**
 * «Когда сообщить»: plain choices that come from what was found, a text, a number or own words. `onChange` gets undefined
 * while the condition is not finished. Give it `key={JSON.stringify(subject)}`: another subject has other choices.
 */
export function RuleField({ generation, subject, found, value, onChange, disabled, waits }: {
  /** A run of a process waits for it: it goes on, also when the condition holds already. */ waits?: boolean
  generation: number; subject: ObservationSubject; found?: FoundSubject; value?: ObservationRule; disabled?: boolean
  onChange: (rule: ObservationRule | undefined) => void
}) {
  const { semantic } = useWatchLimits()
  const perimeter = usePerimeter(generation, subject)
  const words = semantic && !perimeter && !found?.closed
  const choices = useMemo(() => ruleChoices(subject, { facts: found?.facts, words: words || value?.kind === 'words' }), [subject, found, words, value?.kind])
  const [draft, edit] = useState(() => draftOf(value, choices))
  const chosen = choices.find(item => item.id === draft.choice)
  function change(patch: Partial<Draft>) {
    const next = { ...draft, ...patch }
    edit(next)
    onChange(ruleOf(next, choices))
  }
  useEffect(() => {
    if (chosen) return
    change({ choice: (found?.restless && choices.find(item => item.ask === 'contains') || choices[0])!.id })
  })
  const trial = useTrial(generation, subject, found && ruleOf(draft, choices), chosen?.ask, waits)
  const title = waits ? 'Когда продолжить' : 'Когда сообщить'
  const series = subject.kind === 'grafana' && found ? seriesNames(found.start) : []
  return <div className="observe-rule">
    <Row label={title}><Select aria-label={title} value={draft.choice ?? ''} disabled={disabled} onChange={choice => change({ choice, text: '' })}>
      {choices.map(item => <Option key={item.id} value={item.id}>{item.label}</Option>)}
    </Select></Row>
    {(chosen?.ask === 'contains' || chosen?.ask === 'gone') && <Field aria-label="Текст" placeholder="Текст, например «Готово»" maxLength={120} value={draft.text} disabled={disabled}
      onChange={event => change({ text: event.target.value })} />}
    {chosen?.ask === 'status' && <Field aria-label="Статус" placeholder="Статус, как он называется в Jira" maxLength={120} value={draft.text} disabled={disabled}
      onChange={event => change({ text: event.target.value })} />}
    {chosen?.ask === 'words' && <>
      <Field aria-label="Условие своими словами" placeholder="Например: назвали новую дату выпуска" maxLength={500} value={draft.text} disabled={disabled}
        onChange={event => change({ text: event.target.value })} />
      <p className="observe-note">После каждого изменения прочитанный текст получит Codex и решит, выполнено ли условие.</p>
    </>}
    {chosen?.ask === 'number' && <div className="observe-number">
      {series.length > 1 ? <Select aria-label="Какая линия" value={draft.after} disabled={disabled} onChange={after => change({ after })}>
        <Option value="">Любая линия</Option>
        {[...new Set([...series, ...(draft.after ? [draft.after] : [])])].map(name => <Option key={name} value={name}>{name}</Option>)}
      </Select> : subject.kind !== 'grafana' && <Field aria-label="Текст перед числом" placeholder="Текст перед числом" maxLength={120} value={draft.after} disabled={disabled}
        onChange={event => change({ after: event.target.value })} />}
      <Select aria-label="Больше или меньше" value={draft.op} disabled={disabled} onChange={op => change({ op: op as Draft['op'] })}>
        <Option value="above">больше</Option><Option value="below">меньше</Option>
      </Select>
      <Field aria-label="Предел" inputMode="decimal" placeholder="Число" maxLength={30} value={draft.value} disabled={disabled} onChange={event => change({ value: event.target.value })} />
    </div>}
    {chosen?.ask === 'number' && draft.value.trim() && typedNumber(draft.value) === undefined && <Notice kind="warning">Предел нужен числом, например 12,5.</Notice>}
    {trial && <p className="observe-note" role="status">{trial}</p>}
  </div>
}

/** Whether the code of this repository stays on this computer; false for anything else. */
export function usePerimeter(generation: number, subject?: ObservationSubject) {
  const place = subject?.kind === 'repository' ? subject.folder + ':' + subject.node : undefined
  const [closed, set] = useState(false)
  useEffect(() => {
    if (!place) return set(false)
    const [folder, node] = place.split(':') as [string, string]
    let live = true
    // Until the answer comes the code stays inside.
    set(true)
    window.flow?.repos.branches({ generation, folder, node }).then(({ perimeter }) => { if (live) set(perimeter) }, () => {})
    return () => { live = false }
  }, [generation, place])
  return closed
}

/** How the unfinished condition looks against what was read a moment ago. Requests and tasks would have to be read again. */
function useTrial(generation: number, subject: ObservationSubject, rule: ObservationRule | undefined, ask?: RuleChoice['ask'], waits?: boolean) {
  const [text, tell] = useState('')
  const key = rule && (ask === 'contains' || ask === 'gone' || ask === 'number') && !['github', 'gitlab', 'jira'].includes(subject.kind) ? JSON.stringify(rule) : ''
  useEffect(() => {
    tell('')
    if (!key) return
    let live = true
    const timer = setTimeout(() => {
      window.flow!.watches.probe({ generation, subject, rule: JSON.parse(key) as ObservationRule }).then(probe => {
        if (!live || !probe.ok) return
        const number = probe.value === null ? '' : 'Сейчас ' + factText('', probe.value) + '. '
        tell(ask === 'number' && probe.value === null ? 'Такого числа здесь сейчас нет. Проверьте текст перед числом.' :
          probe.holds ? number + (waits ? 'Условие уже выполнено: прогон не будет ждать.' : 'Условие уже выполнено. Сообщим, когда оно перестанет выполняться и выполнится снова.') : number || 'Сейчас условие не выполнено.')
      }, () => {})
    }, 500)
    return () => { live = false; clearTimeout(timer) }
  }, [generation, subject, key, ask, waits])
  return text
}

/** «Как часто»: only what this subject allows. */
export function PaceField({ subject, value, onChange, disabled }: { subject: ObservationSubject; value: number; onChange: (minutes: number) => void; disabled?: boolean }) {
  const { minimum } = observationPace(subject)
  const options = [...new Set([1, 5, 10, 15, 30, 60, 180, 360, 1440, 10_080, value])].filter(minutes => minutes >= minimum).sort((a, b) => a - b)
  return <Row label="Как часто проверять"><Select aria-label="Как часто проверять" value={value} disabled={disabled} onChange={next => onChange(Number(next))}>
    {options.map(minutes => <Option key={minutes} value={minutes}>{paceText(minutes).replace('р', 'Р')}</Option>)}
  </Select></Row>
}
