import { useEffect, useState } from 'react'
import { Button, Card, Chip, Field, Option, Select } from '@flow/design-system'
import { communicationGraph, companySummaryGraph, dailyMailGraph, dailyMailId, isExchangeMail, type MessageArea, type MessageTrigger,summaryGraph, type WorkflowSummary } from '@flow/shared'
import { ArrowRight, Science, Spline } from './icons'
import { MailTemplate } from './mail-review'
import { Rules } from './rules'
import { channelNames } from './comm-data'
import { workflowLink } from './routes'
import './workflow.css'

export function WorkflowShelf({ live = false }: { live?: boolean }) {
  const [waiting,setWaiting]=useState(true)
  const [seconds,setSeconds]=useState(live ? 86400 : 120)
  const [areas,setAreas] = useState<MessageArea[]>([])
  const [channel,choose] = useState(0)
  const [items, setItems] = useState<WorkflowSummary[]>([])
  const [mailSource, setMailSource] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [failed, setFailed] = useState(false)
  const [rules, toggleRules] = useState(() => window.location.hash.includes('rules=1'))
  const [creating, setCreating] = useState(false)
  const [missing, setMissing] = useState(false)
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let sequence = 0
    void api.comms.areas().then(setAreas,()=>setAreas([]))
    const update = () => {
      const ticket = ++sequence
      api.workflows.list().then(async value => {
        const mail = value.some(item => item.id === dailyMailId) ? await api.workflows.get(dailyMailId).catch(() => undefined) : undefined
        if (ticket !== sequence) return
        const source = mail?.applied?.status === 'active' ? mail.published : mail?.draft ?? mail?.published
        setMailSource(source ? isExchangeMail(source.graph) ? 'Exchange через okno' : 'Apple Mail' : 'Exchange')
        setItems(value)
        setFailed(false)
      }, () => { if (ticket === sequence) setFailed(true) })
    }
    const stop = api.on('workflows.changed', update)
    update()
    return () => { ++sequence; stop() }
  }, [attempt])

  async function create(area?: MessageTrigger | 'apple-mail') {
    if (!window.flow) return
    setCreating(true)
    try {
      const ids = new Set((await window.flow.workflows.list()).map(row => row.id))
      if (area === 'apple-mail') {
        if (!ids.has(dailyMailId)) await window.flow.workflows.saveDraft({ graph: dailyMailGraph(), expected: null })
        window.location.hash = workflowLink(dailyMailId)
        return
      }
      const base = area ? 'request-date-'+area.source : 'morning-digest'
      let id = base
      for (let index = 2; ids.has(id); index++) id = base + '-' + index
      // Outside the test profile a summary starts from the company's Sentry connection and its first project (S6-17.3c).
      const sentry = live ? (await window.flow.company.connections.list()).map(view => view.connection).find(item => item.kind === 'sentry') : undefined
      if (live && !area && (sentry?.kind !== 'sentry' || !sentry.projects[0])) { setMissing(true); return }
      setMissing(false)
      const graph=area ? communicationGraph(id,live ? 'messages' : 'billing-api',area,undefined,waiting?seconds:undefined) :
        sentry?.kind === 'sentry' && sentry.projects[0] ? companySummaryGraph(id, sentry.name, sentry.projects[0]) : summaryGraph(id,'billing-api','billing')
      await window.flow.workflows.saveDraft({graph,expected:null})
      window.location.hash = workflowLink(id)
    } catch { setFailed(true) } finally { setCreating(false) }
  }
  return <section className="flow-shelf" aria-label="Каталог процессов">
    <div className="workflow-toolbar">
      <div><h2>Мои процессы</h2><p>Настройте шаги и проверьте результат перед запуском.</p></div>
      <div className="workflow-actions">
        <Button aria-expanded={rules} onClick={() => toggleRules(!rules)}>Правила событий</Button>
        {live && navigator.platform.startsWith('Mac') && !items.some(item => item.id === dailyMailId) &&
          <Button variant="tonal" disabled={creating} onClick={() => void create('apple-mail')}>Добавить сводку почты</Button>}
        <Button variant="primary" onClick={() => void create()} disabled={creating}>
        <Science size={20} />{creating ? 'Создаём…' : 'Создать сводку'}</Button>
      </div>
    </div>
    {!!areas.length && <details className="message-example">
      <summary>Уточнить срок · {live ? 'процесс от сообщения' : 'учебный процесс'}</summary>
      {live ? <p>Каждое новое сообщение из выбранного источника запускает процесс: Codex готовит вопрос, а вы решаете во
        «Входящих», отправить ли его. Сначала включите канал с ответами в <a href="#/settings?group=connectors">«Каналах связи»</a>.
        Задание для Codex меняется в редакторе процесса. Уже загруженные сообщения процесс пропустит.</p> : <p>Для первого запуска откройте <a href="#/extensions/connections">подключения</a> и выберите «Подключить без загрузки».
        Проверьте и опубликуйте процесс, затем обновите канал во <a href="#/inbox/messages">«Входящих»</a>.
        Уже загруженные сообщения процесс пропустит.</p>}
      <div className="workflow-actions">
        <label>Источник<Select className="flow-field" value={channel} onChange={next => choose(Number(next))}>
          {areas.map(({trigger:area,title},i)=><Option key={i} value={i}>{channelNames[area.source]} · {title ?? (area.scope==='stand'?'Стенд':area.scope==='meeting'?'Встреча':area.scope)}</Option>)}
        </Select></label>
        <label><input type="checkbox" checked={waiting} onChange={e=>setWaiting(e.target.checked)}/> Ждать ответа</label>
        {waiting && (live ? <label>Срок в часах<Field type="number" min={1} max={8760} value={seconds/3600||''}
          onChange={e=>setSeconds(Number(e.target.value)*3600)}/></label> :
          <label>Срок в секундах<Field type="number" min={1} max={31536000} value={seconds||''}
            onChange={e=>setSeconds(Number(e.target.value))}/></label>)}
        <Button variant="tonal" disabled={creating || waiting && (!Number.isInteger(seconds) || seconds<1 || seconds>31536000)}
          onClick={()=>create(areas[channel]?.trigger)}>Создать «Уточнить срок»</Button>
      </div>
      {waiting && <p>После доставки ждём ответа в исходной беседе. Если срок истечёт, предложим напоминание. Оно останется черновиком до вашего решения.</p>}
    </details>}
    {missing && <p role="alert">Добавьте подключение Sentry с проектом в <a href="#/settings?group=connectors">Настройках</a>, чтобы создать сводку.</p>}
    {rules && <Rules workflows={items.filter(item => item.id !== dailyMailId)} live={live} />}
    {failed && <p role="alert">Не удалось обновить каталог. <Button onClick={() => setAttempt(a => a + 1)}>Повторить</Button></p>}
    <div className="workflow-cards">
      {items.map(item => <Card key={item.id}>
        <a href={workflowLink(item.id)} aria-label={'Открыть схему «' + item.name + '»' +
          (items.some(other => other.id !== item.id && other.name === item.name) ? ' · ' + item.id : '')}>
          <span className="workflow-symbol"><Spline size={24} /></span>
          <span><strong>{item.name}</strong><small>{item.id === dailyMailId ? mailSource + ' · 09:00 МСК' :
            item.id === 'sentry-fix' ? live ? 'Встроенный процесс' : 'PAY-241 · Шаблон' : item.id}</small></span>
          <Chip>{item.state === 'invalid' ? 'Проверить файл' :
            item.state === 'unavailable' ? 'Недоступен' : item.state === 'loading' ? 'Загрузка…' :
            item.draft ? item.state === 'active' ? 'Активен · Правки' : 'Черновик' :
            item.state === 'active' ? 'Активен' : 'Остановлен'}</Chip><ArrowRight size={18} />
        </a>
      </Card>)}
      <MailTemplate />
    </div>
  </section>
}
