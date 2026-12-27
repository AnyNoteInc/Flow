import { useEffect, useState } from 'react'
import { Button, Card, Chip } from '@flow/design-system'
import { dailyMailGraph, dailyMailId, isExchangeMail, summaryGraph, type WorkflowSummary } from '@flow/shared'
import { ArrowRight, Science, Spline } from './icons'
import { MailTemplate } from './mail-review'
import { Rules } from './rules'
import { workflowLink } from './routes'
import './workflow.css'

export function WorkflowShelf({ live = false }: { live?: boolean }) {
  const [items, setItems] = useState<WorkflowSummary[]>([])
  const [mailSource, setMailSource] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [failed, setFailed] = useState(false)
  const [rules, toggleRules] = useState(() => window.location.hash.includes('rules=1'))
  const [creating, setCreating] = useState(false)
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let sequence = 0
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

  async function create(kind: 'summary' | 'apple-mail') {
    if (!window.flow) return
    setCreating(true)
    try {
      const ids = new Set((await window.flow.workflows.list()).map(row => row.id))
      if (kind === 'apple-mail') {
        if (!ids.has(dailyMailId)) await window.flow.workflows.saveDraft({ graph: dailyMailGraph(), expected: null })
        window.location.hash = workflowLink(dailyMailId)
        return
      }
      const base = 'morning-digest'
      let id = base
      for (let index = 2; ids.has(id); index++) id = base + '-' + index
      await window.flow.workflows.saveDraft({ graph: summaryGraph(id, 'billing-api', 'billing'), expected: null })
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
        {!live && <Button variant="primary" onClick={() => void create('summary')} disabled={creating}>
          <Science size={20} />{creating ? 'Создаём…' : 'Создать сводку'}</Button>}
      </div>
    </div>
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
            item.state === 'unavailable' ? item.blocked === 'rights' ? 'Нужно подтвердить' : 'Недоступен' : item.state === 'loading' ? 'Загрузка…' :
            item.draft ? item.state === 'active' ? 'Активен · Правки' : 'Черновик' :
            item.state === 'active' ? 'Активен' : 'Остановлен'}</Chip><ArrowRight size={18} />
        </a>
      </Card>)}
      <MailTemplate />
    </div>
  </section>
}
