import { useEffect, useState } from 'react'
import { Button, Card, Chip, Field } from '@flow/design-system'
import { eventLevel, paymentRuleFor, routeRule, type RouteRule, type WorkflowSummary } from '@flow/shared'

const paymentRule = paymentRuleFor('billing')
const levels = { debug: 'Отладка', info: 'Информация', warning: 'Предупреждение', error: 'Ошибка', fatal: 'Критическая ошибка' }
const sources = { sentry: 'Sentry', jira: 'Jira', gitlab: 'GitLab' }

export function Rules({ workflows, live = false }: { workflows: WorkflowSummary[]; live?: boolean }) {
  const [items, display] = useState<RouteRule[]>([])
  const [edit, set] = useState<RouteRule>()
  const [busy, wait] = useState(false)
  const [retry, reload] = useState(0)
  const [error, fail] = useState('')
  const [done, confirm] = useState(false)
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let serial = 0
    const refresh = () => {
      const request = ++serial
      api.rules.list().then(list => {
        if (request === serial) { display(list); fail('') }
      }, () => { if (request === serial) fail('Правила недоступны.') })
    }
    const stop = api.on('rules.changed', refresh)
    refresh()
    return () => { serial++; stop() }
  }, [retry])
  function start(item?: RouteRule) {
    confirm(false)
    fail('')
    set(item ?? { ...paymentRule, ...(live && { project: '' }), revision: 0, id: 'rule-' + crypto.randomUUID().slice(0, 8), inbox: 'ask' })
  }
  async function save() {
    if (!window.flow || busy || !edit) return
    const result = routeRule.safeParse(edit)
    if (!result.success || (!live && edit.workflowId === paymentRule.workflowId && edit.project !== paymentRule.project)) {
      fail(edit.workflowId === 'sentry-fix'
        ? live ? 'Для разбора ошибок нужны Sentry, проект Sentry, событие issue.created и статус unresolved. Проверьте также поля правила.' :
          'Для разбора оплаты нужны Sentry, проект billing, событие issue.created и статус unresolved. Проверьте также поля правила.'
        : 'Проверьте проект, тип события, уровень и период повторов.')
      return
    }
    wait(true)
    fail('')
    try {
      const saved = await window.flow.rules.save(result.data)
      display(rows => [...rows.filter(row => row.id !== saved.id), saved])
      set(undefined)
      confirm(true)
    } catch { fail('Правило изменилось или назначению нужна опубликованная версия с таким событием и проектом.') }
    finally { wait(false) }
  }
  return <Card className="event-rules">
    <header>
      <div><h3>Правила событий</h3><p>Условия определяют процесс и порядок в очереди. Внешние действия требуют отдельного одобрения.</p></div>
      {!edit && <Button variant="tonal" onClick={() => start()}>Новое правило</Button>}
    </header>
    {live && <p>Проект — имя проекта в Sentry, Jira или GitLab. «Разбор ошибок» запустится, если к проекту Sentry привязан репозиторий,
      а его код доступен Codex. <a href="#/settings?group=repos">Репозитории</a></p>}
    {error && <p role="alert">{error} <Button variant="text" disabled={busy}
      onClick={() => { set(undefined); reload(n => n + 1) }}>Загрузить снова</Button></p>}
    {done && <p role="status">Правило сохранено. Оно действует для новых событий.</p>}
    {edit ? <form onSubmit={event => { event.preventDefault(); void save() }}>
      <label>Источник<select className="flow-field" value={edit.source} onChange={e => set({ ...edit,
        source: e.target.value as RouteRule['source'], minimum: undefined, state: undefined })}>
        {Object.entries(sources).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <label>Тип события<Field value={edit.eventType} required maxLength={80} onChange={e => set({ ...edit, eventType: e.target.value })} /></label>
      <label>Проект<Field value={edit.project} required maxLength={64} onChange={e => set({ ...edit, project: e.target.value })} /></label>
      <label>Статус объекта<Field value={edit.state ?? ''} placeholder="Любой" maxLength={80} onChange={e => set({ ...edit, state: e.target.value || undefined })} /></label>
      <label>Уровень от<select className="flow-field" value={edit.minimum ?? ''}
        onChange={e => set({ ...edit, minimum: e.target.value as RouteRule['minimum'] || undefined })}>
        <option value="">Любой</option>{eventLevel.options.map(key => <option value={key} key={key}>{levels[key]}</option>)}
      </select></label>
      <label>Заголовок содержит<Field value={edit.contains ?? ''} placeholder="Любой текст" maxLength={120}
        onChange={e => set({ ...edit, contains: e.target.value || undefined })} /></label>
      <label>Куда направить<select className="flow-field" value={edit.workflowId} onChange={e => set({ ...edit, workflowId: e.target.value })}>
        {!workflows.some(w => w.id === edit.workflowId) && <option value={edit.workflowId}>{edit.workflowId}</option>}
        {workflows.map(workflow => <option key={workflow.id} value={workflow.id}>{workflow.name} · {workflow.id}</option>)}
      </select></label>
      <label>Приоритет от 0 до 9<Field type="number" min={0} max={9} required value={edit.priority}
        onChange={e => set({ ...edit, priority: Number(e.target.value) })} /></label>
      <label>Игнорировать повторы, мин<Field type="number" min={1} max={43200} required value={edit.windowMinutes}
        onChange={e => set({ ...edit, windowMinutes: Number(e.target.value) })} /></label>
      <label>Перед запуском<select className="flow-field" value={edit.inbox}
        onChange={e => set({ ...edit, inbox: e.target.value as RouteRule['inbox'] })}>
        <option value="ask">Спросить во «Входящих»</option><option value="direct">Сразу в очередь</option>
      </select></label>
      <label className="rule-switch">Включено<input type="checkbox" role="switch" className="flow-switch" checked={edit.enabled}
        onChange={e => set({ ...edit, enabled: e.target.checked })} /></label>
      <footer><Button variant="text" disabled={busy} onClick={() => { set(undefined); fail('') }}>Отмена</Button>
        <Button type="submit" variant="primary" disabled={busy}>Сохранить правило</Button></footer>
    </form> : items.map(item => <section key={item.id}>
      <div><strong>{sources[item.source]} · {item.project} → {workflows.find(w => w.id === item.workflowId)?.name ?? item.workflowId}</strong>
        <p>{item.eventType}{item.state && ' · ' + item.state}{item.minimum && ' · От уровня «' + levels[item.minimum] + '»'}
          {item.contains && ' · «' + item.contains + '»'} · Приоритет {item.priority} · {item.windowMinutes} мин</p></div>
      <Chip>{!item.enabled ? 'Выключено' : item.inbox === 'ask' ? 'Через «Входящие»' : 'В очередь'}</Chip>
      <Button onClick={() => start(item)}>Изменить правило</Button>
    </section>)}
  </Card>
}
