import { useEffect, useState } from 'react'
import { Button, Empty, Notice } from '@flow/design-system'
import { dailyMailId, isExchangeMail, type WorkflowSummary } from '@flow/shared'
import { Add, ArrowRight } from './icons'
import { MailTemplate } from './mail-review'
import { MessageProcess } from './message-process'
import { CreateProcess } from './process-create'
import { workflowLink } from './routes'
import { Rules } from './rules'
import './workflow.css'

/** The state in one word, and whether the person has to look into it. */
export function summaryState({ state, draft, blocked }: WorkflowSummary): { text: string; tone?: 'completed' | 'waiting' | 'failed' } {
  switch (state) {
    case 'invalid': return { text: 'Файл повреждён', tone: 'failed' }
    case 'unavailable': return { text: blocked === 'rights' ? 'Нужно подтвердить' : 'Не запускается', tone: 'waiting' }
    case 'loading': return { text: 'Загружаем…' }
    case 'active': return { text: draft ? 'Опубликован, есть новые правки' : 'Опубликован', tone: 'completed' }
    default: return { text: draft ? 'Черновик' : 'Остановлен' }
  }
}

export function WorkflowShelf({ live = false }: { live?: boolean }) {
  const [items, setItems] = useState<WorkflowSummary[]>()
  const [mail, setMail] = useState('')
  const [attempt, retry] = useState(0)
  const [failed, setFailed] = useState(false)
  const [rules, showRules] = useState(() => window.location.hash.includes('rules=1'))
  const [creating, create] = useState(false)
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let ticket = 0
    const update = () => {
      const mine = ++ticket
      api.workflows.list().then(async list => {
        const record = list.some(item => item.id === dailyMailId) ? await api.workflows.get(dailyMailId).catch(() => undefined) : undefined
        if (mine !== ticket) return
        const source = record?.applied?.status === 'active' ? record.published : record?.draft ?? record?.published
        setMail(source ? (isExchangeMail(source.graph) ? 'Exchange через okno' : 'Apple Mail') + ' · каждый день в 09:00 МСК' : '')
        setItems(list)
        setFailed(false)
      }, () => { if (mine === ticket) setFailed(true) })
    }
    const stop = api.on('workflows.changed', update)
    update()
    return () => { ticket++; stop() }
  }, [attempt])

  const twins = (item: WorkflowSummary) => !!items?.some(other => other.id !== item.id && other.name === item.name)
  const note = (item: WorkflowSummary) => item.id === dailyMailId ? mail : item.id === 'sentry-fix' ? live ? 'Встроенный процесс' : 'PAY-241 · Шаблон' : twins(item) ? item.id : ''
  return <section className="flow-shelf" aria-label="Каталог процессов">
    <header>
      <Button variant="primary" disabled={!items} onClick={() => create(true)}><Add size={20} />Создать процесс</Button>
      <Button variant="text" aria-expanded={rules} onClick={() => showRules(!rules)}>Правила событий</Button>
    </header>
    {rules && <Rules workflows={items?.filter(item => item.id !== dailyMailId) ?? []} live={live} />}
    {failed && <Notice kind="error" action={<Button variant="text" onClick={() => retry(value => value + 1)}>Повторить</Button>}>Не удалось обновить список процессов.</Notice>}
    {items && !items.length && <Empty>Процесс — это цепочка блоков: Codex делает по ней одну и ту же работу по кнопке, по расписанию или из чата.</Empty>}
    <ul className="process-rows" aria-label="Процессы">
      {items?.map(item => {
        const { text, tone } = summaryState(item), about = note(item)
        return <li key={item.id}><a href={workflowLink(item.id)} aria-label={'Открыть схему «' + item.name + '»' + (twins(item) ? ' · ' + item.id : '')}>
          <span><strong>{item.name}</strong>{about && <small>{about}</small>}</span><span data-run={tone}>{text}</span><ArrowRight size={18} /></a></li>
      })}
      <MailTemplate />
    </ul>
    <MessageProcess live={live} />
    {creating && <CreateProcess items={items ?? []} live={live} close={() => create(false)} />}
  </section>
}
