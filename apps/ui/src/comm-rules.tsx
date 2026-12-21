import { useId, useState } from 'react'
import { Button, Option, Select } from '@flow/design-system'
import { commRules, type CommRules, type CommSchedule, type CommView } from '@flow/shared'
import { Bot } from './icons'
import { channelNames, commHref, type CommData } from './comm-data'
import './comm-rules.css'

const scopes = { off: 'Выключен', all: 'Все каналы', ...channelNames }
const zones = ['UTC', ...Intl.supportedValuesOf('timeZone')]
function RuleForm({ generation, schedule, live }: { generation: number, schedule: CommSchedule, live: boolean }) {
  const [rules,set] = useState(schedule.rules)
  const [busy,wait] = useState(false)
  const [error,fail] = useState(false)
  const zonesId = useId()
  const { review, timeZone, draftStatus, daily } = schedule.rules
  const valid = commRules.safeParse(rules).success
  function patch(value: Partial<CommRules>) { set({ ...rules,...value }); fail(false) }
  async function save() {
    if (busy || !valid) return
    wait(true); fail(false)
    try { await window.flow!.comms.setRules({ generation,rules }) }
    catch { fail(true) } finally { wait(false) }
  }
  return <section className="comm-rules" aria-label="Правила разбора">
    <h3><Bot size={21}/>Правила разбора</h3>
    <div>
      <strong>{live ? 'Черновики' : 'Вопрос о статусе'}</strong><p>{draftStatus ? 'Предложить черновик с пояснением.' : live ? 'Отвечаете сами, без черновика.' : 'Оставить вопрос вам.'}</p>
      <strong>{live ? 'Без Codex' : 'Учебные клиенты'}</strong><p>{review === 'off' ? live ? 'Codex разбирает все каналы.' : 'Общие правила для всех каналов.' :
        scopes[review] + (live ? ' · сообщения не уходят в Codex, вы разбираете их сами.' : ' · разобрать вручную, даже если можно подготовить черновик.')}</p>
      <strong>Сводка Telegram</strong><p>{daily ? 'Каждый день в 18:00 · ' + timeZone : 'Выключена'}</p>
    </div>
    {schedule.digest && <div className="comm-daily"><strong>Сводка за {new Date(schedule.digest.at).toLocaleDateString('ru',{ timeZone })}</strong>
      {schedule.digest.rows.map(row => <a key={row.id} href={commHref(row.id)}>{row.author} · {row.excerpt}</a>)}</div>}
    <details><summary>Изменить правила</summary>
      <div>
        <p>Правила применятся к новым сообщениям. Ручной разбор имеет приоритет.</p>
        <label>{live ? 'Не отправлять в Codex' : 'Разбирать клиентов вручную'}
          <Select value={rules.review} onChange={next => patch({ review:next as CommRules['review'] })}>
            {Object.entries(scopes).filter(([key]) => key !== 'mattermost' || !live).map(([key,label]) => <Option key={key} value={key}>{label}</Option>)}
          </Select>
        </label>
        <label><input type="checkbox" checked={rules.draftStatus} onChange={e => patch({ draftStatus:e.target.checked })}/>
          {live ? 'Предлагать черновики ответов' : 'Предлагать ответ о статусе'}</label>
        <label><input type="checkbox" checked={rules.daily} onChange={e => patch({ daily:e.target.checked })}/>
          Сводка Telegram в 18:00</label>
        <label>Часовой пояс
          <input value={rules.timeZone} list={zonesId} maxLength={80} onChange={e => patch({ timeZone:e.target.value })}/>
          <datalist id={zonesId}>{zones.map(zone => <option key={zone} value={zone}/>)}</datalist>
        </label>
        {!valid && <small>Выберите часовой пояс из списка.</small>}
        <Button variant="tonal" disabled={busy || !valid} onClick={save}>Сохранить правила</Button>
        {error && <p role="alert">Правила не сохранены. Обновите данные и повторите.</p>}
      </div>
    </details>
    <p className="comm-policy">Вложения не открываем. Для каждого ответа нужно ваше одобрение.</p>
  </section>
}
export function MessageRules({ data }: { data: CommData }) {
  if (!data.schedule || data.generation === undefined) return null
  return <RuleForm live={data.live} key={data.generation + '-' + data.schedule.rules.revision} generation={data.generation} schedule={data.schedule}/>
}

function localInput(at: number) {
  return new Date(at - new Date(at).getTimezoneOffset() * 60_000).toISOString().slice(0,16)
}
export function ReplyLater({ item, generation, disabled }: { item: CommView, generation: number, disabled: boolean }) {
  const [time,set] = useState(() => localInput(Date.now() + 3600000))
  const [busy,wait] = useState(false)
  const [error,fail] = useState(false)
  const { id, version, digest, until, status } = item
  const sent = status === 'sent'
  const due = Date.parse(time)
  const valid = due > Date.now() && due <= Date.now() + 365 * 86400000 && localInput(due) === time
  if (item.runId || !until && (sent ? !/напиш|уточн|сообщ|верн[уеё]|завтра|отвеч|верну|позже|дам знать/iu.test(item.draft ?? '') :
    !['manual','draft'].includes(status))) return null
  async function apply() {
    if (busy || disabled || !until && !valid) return
    wait(true); fail(false)
    const ref = { id,version,digest }
    const input = until ? { ...ref,decision:'resume' as const } : { ...ref,decision:'later' as const,until:due }
    try { await window.flow!.inbox.decideMessage({ generation,input }) }
    catch { fail(true) } finally { wait(false) }
  }
  return <section className="comm-later" aria-label="Напоминание">
    {until ? <footer>
      <p>Вернётся во «Входящие» {new Date(until).toLocaleString('ru')}</p>
      <Button disabled={busy || disabled} onClick={apply}>{sent ? 'Отменить напоминание' : 'Ответить сейчас'}</Button>
    </footer> : <details>
      <summary>{sent ? 'Обещали вернуться к вопросу? Поставить напоминание' : 'Ответить позже'}</summary>
      <p>Вернём беседу во «Входящие» по местному времени. Автоматической отправки нет.</p>
      <footer>
        <label>Когда напомнить<input type="datetime-local" value={time} onChange={e => { set(e.target.value); fail(false) }}/></label>
        <Button variant="tonal" disabled={busy || disabled || !valid} onClick={apply}>Напомнить</Button>
      </footer>
      {!valid && <p>Выберите время в пределах следующего года.</p>}
      {disabled && <p>Сначала сохраните правку.</p>}
    </details>}
    {error && <p role="alert">Проверьте срок и актуальность беседы.</p>}
  </section>
}
