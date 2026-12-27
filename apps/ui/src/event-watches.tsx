import { useEffect, useRef, useState } from 'react'
import { Button } from '@flow/design-system'
import type { SourceExample, WatchCondition, WatchView } from '@flow/shared'
import { commHref, type CommData } from './comm-data'
import { MessageWatchForm } from './comm-watch'
import { Science } from './icons'
import { shortDate } from './observation-text'
import { actionLabels, watchCreators, watchLabels, watchSources, type WatchData } from './watch-data'

// Observations of the training profile's recorded events. Nothing else has them (S8-10).
type Scenario = { label: string; target: string; condition: WatchCondition; sample: SourceExample; button: string }
const scenarios: Scenario[] = [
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
function scenarioFor(item: WatchView) {
  return scenarios.find(row => row.target === item.target && row.sample.source === item.source &&
    row.condition.event === item.condition.event && row.condition.value === item.condition.value &&
    row.condition.field === item.condition.field)
}

export function EventWatches({ data, selected, conversations }: { data: WatchData; conversations: CommData; selected: string | null }) {
  const [form, edit] = useState<WatchView>()
  const [busy, wait] = useState(false)
  const [failed, fail] = useState(false)
  const [result, show] = useState('')
  const focus = useRef<HTMLElement>(null)
  const { items, generation, cards } = data
  useEffect(() => { if (selected) focus.current?.scrollIntoView({ block: 'nearest' }) }, [selected])
  if (!items.length || generation === undefined) return null
  async function act(item: Pick<WatchView, 'id' | 'revision'>, example?: SourceExample) {
    if (busy || !window.flow || generation === undefined) return
    fail(false); show(''); wait(true)
    try {
      if (example) {
        await window.flow.connectors.sample(example)
        show('Событие получено. Результаты совпадений появятся во «Входящих».')
      } else {
        await window.flow.watches.cancel({ generation, id: item.id, revision: item.revision })
        show('Наблюдение снято.')
      }
    } catch { fail(true) } finally { wait(false) }
  }
  const message = form && conversations.rows.find(row => row.id === form.target)
  return <section className="flow-card watch-events" aria-label="Учебные события">
    <h2>Учебные события</h2>
    {form && message && <MessageWatchForm item={form} message={message} generation={generation} finish={saved => { if (saved) show('Изменения сохранены.'); edit(undefined) }} />}
    {failed && <p role="alert">Источник или версия наблюдения недоступны.</p>}
    {result && <p role="status">{result}</p>}
    {items.map(item => {
      const active = item.status === 'waiting', scenario = scenarioFor(item)
      const message = conversations.rows.find(row => row.id === item.target)
      const title = message?.subject ?? (item.project === 'messages' ? 'Недоступная беседа' : item.target)
      const notice = cards.find(card => card.hit.watchId === item.id)
      return <article key={item.id} ref={selected === item.id ? focus : null} aria-label={watchSources[item.source] + ' · ' + title}>
        <strong>{title} · {scenario?.label ?? 'Новый ответ'}</strong>
        <p><span>{watchLabels[active ? item.error ?? 'waiting' : item.status]}</span> · {watchSources[item.source]} · {watchCreators[item.creator]} · {actionLabels[item.action.kind]} · до {shortDate(item.expiresAt)}</p>
        <footer>
          {message && <a href={commHref(message.id)}>Открыть беседу</a>}
          {item.runId && <a href={'#/processes?run=' + item.runId}>Связанный прогон</a>}
          {notice && <a href={'#/inbox?item=' + notice.id}>Открыть карточку</a>}
          {active && scenario && !item.error && <Button disabled={busy} variant="tonal" onClick={() => void act(item, scenario.sample)}><Science size={17} />{scenario.button}</Button>}
          {active && message && item.creator !== 'process' && <Button variant="text" disabled={busy} onClick={() => { edit(item); fail(false); show('') }}>Изменить</Button>}
          {active && <Button variant="text" disabled={busy} onClick={() => void act(item)}>{item.creator === 'process' ? 'Снять и остановить прогон' : 'Снять'}</Button>}
        </footer>
      </article>
    })}
  </section>
}
