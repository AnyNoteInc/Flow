import { useState } from 'react'
import { Option, Row, Select } from '@flow/design-system'
import { observationPace, ruleText, subjectText, type ObservationRule, type ObservationSubject, type ObservedWait } from '@flow/shared'
import { PaceField, RuleField, usePerimeter } from './observation-rule'
import { SubjectField, type FoundSubject } from './observation-subject'
import { paceText } from './observation-text'
import { useOwnerGeneration } from './owner'

/** What a block looks like while nothing, or not all of it, is chosen: the schema refuses it, and graphIssues names the field. */
const noSubject: ObservationSubject = { kind: 'page', url: '', login: false }
const noRule: ObservationRule = { kind: 'contains', text: '' }
export const waitsForNothing = ({ subject }: ObservedWait) => subject.kind === 'page' && !subject.url
const plural = new Intl.PluralRules('ru')
export function termText(minutes: number) {
  const [count, words] = minutes % 1440 === 0 ? [minutes / 1440, { one: 'день', few: 'дня', many: 'дней' }] as const :
    minutes % 60 === 0 ? [minutes / 60, { one: 'час', few: 'часа', many: 'часов' }] as const : [minutes, { one: 'минута', few: 'минуты', many: 'минут' }] as const
  return count + ' ' + (words[plural.select(count) as 'one'] ?? words.few)
}
const terms = [60, 240, 1440, 4320, 10_080, 20_160, 43_200]

/** The settings of «Ожидание»: the same fields as a new observation has, and how long the run waits (S8-10, S8-11). */
export function WaitFields({ value, issue, update }: { value: ObservedWait; issue?: string; update?: (value: ObservedWait) => void }) {
  const generation = useOwnerGeneration()
  const [found, setFound] = useState<FoundSubject>()
  // A new subject has no condition of its own yet: the field proposes the one that suits what was read.
  const [fresh, setFresh] = useState(false)
  // The fields keep what is being typed. A change they did not make, such as an undo, opens them anew.
  const now = JSON.stringify(value)
  const [own, setOwn] = useState({ text: now, epoch: 0 })
  if (own.text !== now) { setOwn({ text: now, epoch: own.epoch + 1 }); setFound(undefined); setFresh(false) }
  const empty = waitsForNothing(value), subject = empty ? undefined : value.subject
  const closed = usePerimeter(generation ?? 0, generation === undefined ? undefined : subject)
  if (!update || generation === undefined) return empty ? <p>Не выбрано, за чем следить.</p> :
    <p>{subjectText(value.subject)} · {ruleText(value.rule)} · {paceText(value.everyMinutes)} · не дольше {termText(value.timeoutMinutes)}</p>
  function set(patch: Partial<ObservedWait>) {
    const next = { ...value, ...patch }
    setOwn({ text: JSON.stringify(next), epoch: own.epoch })
    update!(next)
  }
  function choose(next: ObservationSubject | undefined, reading?: FoundSubject) {
    setFound(reading)
    if (JSON.stringify(next) === JSON.stringify(subject)) return
    setFresh(!!next)
    set({ subject: next ?? noSubject, rule: { kind: 'changed' }, everyMinutes: observationPace(next ?? noSubject).usual })
  }
  return <>
    <div className="step-setting"><strong>За чем следить</strong>
      <SubjectField key={own.epoch} generation={generation} value={subject} autoFocus={empty} onChange={choose} /></div>
    {subject && <div className="observe-fields">
      {(found || !fresh) && <RuleField waits key={own.epoch + JSON.stringify(subject)} generation={generation} subject={subject} found={found} value={fresh ? undefined : value.rule}
        onChange={rule => { setFresh(false); set({ rule: rule ?? noRule }) }} />}
      <PaceField subject={subject} value={value.everyMinutes} onChange={everyMinutes => set({ everyMinutes })} />
      <Row label="Сколько ждать" hint="Когда срок выйдет, прогон пойдёт дальше с отметкой об этом.">
        <Select aria-label="Сколько ждать" value={value.timeoutMinutes} onChange={next => set({ timeoutMinutes: Number(next) })}>
          {[...new Set([...terms, value.timeoutMinutes])].sort((a, b) => a - b).map(minutes => <Option key={minutes} value={minutes}>{termText(minutes)}</Option>)}
        </Select>
      </Row>
    </div>}
    {closed && <p className="observe-note">Код этого репозитория не покидает компьютер: агент узнает только, что изменение было.</p>}
    {issue && !(empty && !found) && <small role="alert">{issue}</small>}
  </>
}
