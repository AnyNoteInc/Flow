import { useEffect, useState } from 'react'
import { Button, Field, Option, Select } from '@flow/design-system'
import { communicationGraph, type MessageArea } from '@flow/shared'
import { channelNames } from './comm-data'
import { workflowLink } from './routes'

/** «Уточнить срок»: a process that a message of a channel starts. */
export function MessageProcess({ live }: { live: boolean }) {
  const [waiting, setWaiting] = useState(true)
  const [seconds, setSeconds] = useState(live ? 86400 : 120)
  const [areas, setAreas] = useState<MessageArea[]>([])
  const [channel, choose] = useState(0)
  const [busy, wait] = useState(false)
  const [failed, setFailed] = useState(false)
  useEffect(() => { window.flow?.comms.areas().then(setAreas, () => setAreas([])) }, [])
  async function create() {
    const trigger = areas[channel]?.trigger
    if (!window.flow || !trigger) return
    wait(true)
    setFailed(false)
    try {
      const taken = new Set((await window.flow.workflows.list()).map(item => item.id))
      const base = 'request-date-' + trigger.source
      let id = base
      for (let index = 2; taken.has(id); index++) id = base + '-' + index
      await window.flow.workflows.saveDraft({ graph: communicationGraph(id, live ? 'messages' : 'billing-api', trigger, undefined, waiting ? seconds : undefined), expected: null })
      window.location.hash = workflowLink(id)
    } catch { setFailed(true) } finally { wait(false) }
  }
  if (!areas.length) return null
  return <details className="message-example">
    <summary>Уточнить срок · {live ? 'процесс от сообщения' : 'учебный процесс'}</summary>
    {live ? <p>Каждое новое сообщение из выбранного источника запускает процесс: Codex готовит вопрос, а вы решаете во
      «Входящих», отправить ли его. Сначала включите канал с ответами в <a href="#/inbox/messages">«Сообщениях»</a>.
      Уже загруженные сообщения процесс пропустит.</p> : <p>Для первого запуска откройте <a href="#/inbox/messages">«Сообщения»</a> и выберите «Подключить без загрузки».
      Проверьте и опубликуйте процесс, затем обновите канал там же.
      Уже загруженные сообщения процесс пропустит.</p>}
    <div className="workflow-actions">
      <label>Источник<Select className="flow-field" value={channel} onChange={next => choose(Number(next))}>
        {areas.map(({ trigger: area, title }, i) => <Option key={i} value={i}>{channelNames[area.source]} · {title ?? (area.scope === 'stand' ? 'Стенд' : area.scope === 'meeting' ? 'Встреча' : area.scope)}</Option>)}
      </Select></label>
      <label><input type="checkbox" checked={waiting} onChange={event => setWaiting(event.target.checked)} /> Ждать ответа</label>
      {waiting && (live ? <label>Срок в часах<Field type="number" min={1} max={8760} value={seconds / 3600 || ''}
        onChange={event => setSeconds(Number(event.target.value) * 3600)} /></label> :
        <label>Срок в секундах<Field type="number" min={1} max={31536000} value={seconds || ''} onChange={event => setSeconds(Number(event.target.value))} /></label>)}
      <Button variant="tonal" disabled={busy || waiting && (!Number.isInteger(seconds) || seconds < 1 || seconds > 31536000)} onClick={() => void create()}>Создать «Уточнить срок»</Button>
    </div>
    {waiting && <p>После доставки ждём ответа в исходной беседе. Если срок истечёт, предложим напоминание. Оно останется черновиком до вашего решения.</p>}
    {failed && <p role="alert">Не удалось создать процесс. Повторите.</p>}
  </details>
}
