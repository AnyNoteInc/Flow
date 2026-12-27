import { useEffect, useRef, useState } from 'react'
import { Button, Card, Chip, Option, Select } from '@flow/design-system'
import type { SourceExample, WatchView } from '@flow/shared'
import { MessagesSquare,Eye, GitBranch, Activity, CheckCircle2, SquarePen, Science, Clock } from './icons'
import { actionLabels, watchCreators, watchDate, watchLabels, watchSources, type WatchData } from './watch-data'
import {commHref,type CommData} from './comm-data'
import { conditionLabel, useWatchConnections } from './company-watch-fields'
import { WatchForm, scenarioFor } from './watch-form'
import { ObservedRow } from './observation-cards'
import './watches.css'

const labels = {mail:MessagesSquare,mattermost:MessagesSquare,telegram:MessagesSquare,jira: CheckCircle2, gitlab: GitBranch, sentry: Activity }
export function Watches({ data, selected, conversations, live = false }: { live?: boolean; data: WatchData;conversations:CommData; selected: string | null }) {
  const [form, edit] = useState<WatchView | 'new'>()
  const [source, setSource] = useState('')
  const [creator, setCreator] = useState('')
  const [activeOnly, setActive] = useState(false)
  const [busy, wait] = useState(false)
  const [failed, fail] = useState(false)
  const [result, show] = useState('')
  const focus = useRef<HTMLElement>(null)
  const { items, generation, cards } = data
  const connections = useWatchConnections(live)
  const connected = !live || !!connections?.length
  const ready = !data.loading
  useEffect(() => { if (ready && selected) focus.current?.scrollIntoView({ block: 'nearest' }) }, [ready, selected])
  const visible = items.filter(item => (!source || item.source === source) && (!creator || item.creator === creator) &&
    (!activeOnly || item.status === 'waiting'))
  const count = items.filter(item => item.status === 'waiting').length
  async function act(item: Pick<WatchView, 'id' | 'revision'>, example?: SourceExample) {
    if (busy || !window.flow || generation === undefined) return
    fail(false)
    show('')
    wait(true)
    try {
      if (example) {
        await window.flow.connectors.sample(example)
        show('Событие получено. Результаты совпадений появятся во «Входящих».')
      } else {
        await window.flow.watches.cancel({ generation, id: item.id, revision: item.revision })
        show('Наблюдение снято.')
      }
    } catch { fail(true) }
    finally { wait(false) }
  }
  if (data.failed) return <Card><p role="alert">Не удалось загрузить наблюдения.</p><Button onClick={data.retry}>Повторить</Button></Card>
  if (!ready) return <p role="status">Загружаем наблюдения…</p>
  if (generation === undefined) return <Card>{live ? 'Наблюдения доступны после входа в Codex.' : 'Наблюдения доступны в тестовом профиле.'} <a href="#/extensions/connections">Войти в Codex</a></Card>
  return <section className="watches">
    <header className="watch-toolbar">
      <div>
        <Select className="flow-field" aria-label="Источник наблюдения" value={source} onChange={next => setSource(next)}>
          <Option value="">Все источники</Option>
          {Object.entries(watchSources).map(([key, label]) => <Option key={key} value={key}>{label}</Option>)}
        </Select>
        <Select className="flow-field" aria-label="Кто поставил" value={creator} onChange={next => setCreator(next)}>
          <Option value="">Все авторы</Option>
          {Object.entries(watchCreators).map(([key, label]) => <Option key={key} value={key}>{label}</Option>)}
        </Select>
        <Button variant={activeOnly ? 'tonal' : 'text'} aria-pressed={activeOnly} onClick={() => setActive(!activeOnly)}>
          Только активные · {count}</Button>
      </div>
      <Button variant="primary" disabled={!connected} onClick={() => { edit('new'); fail(false); show('') }}><Eye size={19} />Новое наблюдение</Button>
    </header>
    {live && connections?.length === 0 && <p>Новые наблюдения сейчас недоступны: «Поток» не подключён к Jira и GitLab.</p>}
    {form && <WatchForm connections={live ? connections ?? [] : undefined} generation={generation} message={form!=='new'?conversations.rows.find(r=>r.id===form.target):undefined} item={form === 'new' ? undefined : form} finish={saved => {
      if (saved) {
        setSource(''); setCreator(''); setActive(false)
        show(form === 'new' ? 'Наблюдение создано.' : 'Изменения сохранены.')
        window.location.hash = '#/watches?id=' + saved.id
      }
      edit(undefined)
    }} />}
    {failed && <p role="alert">Источник или версия наблюдения недоступны. Проверьте состояние подключения.</p>}
    {result && <p role="status">{result}</p>}
    {!visible.length && !data.observations.length && <Card className="watch-blank">
      <div><Eye size={32} /></div>
      <h2>{items.length ? 'Ничего не найдено' : 'Не пропустите ответ'}</h2>
      <p>{items.length ? 'Попробуйте изменить фильтры.' : 'Узнайте, когда закроют задачу, ответят в обсуждении или повторится ошибка. Результат появится во «Входящих».'}</p>
      {items.length ? <Button onClick={() => { setSource(''); setCreator(''); setActive(false) }}>Сбросить фильтры</Button> :
        <Button variant="tonal" disabled={!connected} onClick={() => edit('new')}>{live ? 'Новое наблюдение' : 'Следить за PAY-241'}</Button>}
    </Card>}
    <div className="watch-list">
      {data.observations.filter(item => !activeOnly || item.status === 'waiting').map(item =>
        <ObservedRow key={item.id} item={item} busy={busy} onCancel={() => void act(item)} />)}
      {visible.map(item => {
        const Icon = labels[item.source]
        const active = item.status === 'waiting'
        const scenario = live ? undefined : scenarioFor(item)
        const message=conversations.rows.find(row=>row.id===item.target)
        const title=message?.subject??(item.project==='messages'?'Недоступная беседа':item.target)
        const notice = cards.find(card => card.hit.watchId === item.id)
        return <article key={item.id} ref={selected === item.id ? focus : null} className="watch-row"
          aria-label={watchSources[item.source] + ' · ' + title} data-selected={selected === item.id} data-source={item.source}>
          <div className="watch-symbol"><Icon size={23} /></div>
          <div className="watch-main">
            <header>
              <span>{watchSources[item.source]} · {message?.author??(item.project==='messages'?'Переписка':item.project)}</span><span>Автор · {watchCreators[item.creator]}</span>
              <Chip data-watch={active ? item.error ?? 'waiting' : item.status}>{watchLabels[active ? item.error ?? 'waiting' : item.status]}</Chip>
            </header>
            <h2>{title} <span>·</span> {scenario?.label ?? (item.condition.event==='mattermost.mention'?'Упоминание':live && !message ? conditionLabel(item.condition) : 'Новый ответ')}</h2>
            {item.condition.author && <p>Автор ответа · {item.condition.author}</p>}
            {item.condition.contains && <p>В тексте «{item.condition.contains}»</p>}
            {item.condition.meaning && <p>Проверка Codex · {item.condition.meaning}</p>}
            <p>{actionLabels[item.action.kind]}{item.action.kind === 'run' && ' · ' + item.action.id + ' · версия ' + item.action.version.revision}
              {' · '}{item.repeat ? 'Каждый раз' : 'Один раз'}</p>
            <div className="watch-times">
              <span><Clock size={16} />До {watchDate(item.expiresAt)}</span>
              <span>{item.checkedAt ? 'Проверено ' + watchDate(item.checkedAt) : 'Ждём первую проверку'}</span>
            </div>
            <footer>
              {message && <a href={commHref(message.id)}>Открыть беседу</a>}
              {item.runId && <a href={'#/processes?run=' + item.runId}>Связанный прогон</a>}
              {notice && <a href={'#/inbox?item=' + notice.id}>Открыть карточку</a>}
              {active && scenario && !item.error && <Button disabled={busy} variant="tonal"
                onClick={() => void act(item, scenario.sample)}><Science size={17} />{scenario.button}</Button>}
              {active && scenario?.sample.source === 'jira' && item.condition.event === 'issue.status' &&
                <Button variant="text" disabled={busy} onClick={() => void act(item, { source: 'jira', action: 'reopen' })}>Вернуть в Open</Button>}
            </footer>
          </div>
          {active && <div className="watch-actions">
            {item.creator !== 'process' && <Button variant="text" disabled={busy || !message && !(live ? connected : scenario)} onClick={() => {
              edit(item); fail(false); show('')
            }}><SquarePen size={17} />Изменить</Button>}
            <Button disabled={busy} onClick={() => void act(item)}>{item.creator === 'process' ? 'Снять и остановить прогон' : 'Снять'}</Button>
          </div>}
        </article>
      })}
    </div>
    {!live && <p className="watch-hint"><Science size={18} />События взяты из локальных записей. Подключения к рабочим сервисам нет.</p>}
  </section>
}
