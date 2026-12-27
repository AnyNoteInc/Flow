import { useContext, useEffect, useState } from 'react'
import { Button, Empty, ListDetail, Notice, type ListItem } from '@flow/design-system'
import { subjectLink, subjectText, usesLogin, type ObservationReading, type ObservationView, type WatchView } from '@flow/shared'
import type { CommData } from './comm-data'
import { EventWatches } from './event-watches'
import { Add } from './icons'
import { ObservedAddress } from './observation-cards'
import { hasUnfinished, ObservationForm } from './observation-form'
import { lastValue, nearTime, outcomeText, paceText, readingLine, refusalText, shortDate, troubleLabels, troubleText, whenText } from './observation-text'
import { OpenAddress } from './open-address'
import { watchLabels, watchSources, type WatchData } from './watch-data'
import './watches.css'

export function Watches({ data, selected, conversations, live = false }: { live?: boolean; data: WatchData; conversations: CommData; selected: string | null }) {
  const { generation, observations: items } = data
  const [form, open] = useState<'new' | 'edit' | undefined>(() => selected || !hasUnfinished() ? undefined : 'new')
  const [ended, showEnded] = useState(false)
  const [result, tell] = useState('')
  useNow()
  useEffect(() => { if (selected) open(undefined) }, [selected])
  if (data.failed) return <Notice kind="error" action={<Button variant="text" onClick={data.retry}>Повторить</Button>}>Не удалось загрузить наблюдения.</Notice>
  if (data.loading) return <p role="status">Загружаем наблюдения…</p>
  if (generation === undefined) return <Empty action={<a href="#/extensions/connections">Войти в Codex</a>}>Чтобы ставить наблюдения, войдите в Codex.</Empty>

  // Observations of the former connections were closed at the start of this version; the training profile still has its events.
  const old = live ? data.items : []
  const chosen = form === 'new' ? undefined : items.find(item => item.id === selected), former = form === 'new' ? undefined : old.find(item => item.id === selected)
  const active = items.filter(item => item.status === 'waiting'), over = [...items.filter(item => item.status !== 'waiting'), ...old]
  const shown = ended || former || chosen && chosen.status !== 'waiting' ? [...active, ...over] : active
  const current = form === 'new' ? undefined : chosen ?? former ?? shown[0]
  const go = (id: string) => { tell(''); open(undefined); window.location.hash = '#/watches?id=' + id }
  const saved = (item: ObservationView, text: string) => { go(item.id); tell(text) }
  const create = <ObservationForm generation={generation} done={item => saved(item, 'Готово. «Поток» уже читает.')}
    cancel={items.length || old.length ? () => open(undefined) : undefined} />
  const recorded = !live && <EventWatches data={data} conversations={conversations} selected={selected} />
  if (!items.length && !old.length) return <><section className="flow-card watch-first">
    {create}
  </section>{recorded}</>
  return <>
    <ListDetail label="Наблюдения" className="watch-pane" items={shown.map(row)} selected={current?.id} onSelect={go}
      actions={<Button variant="icon" aria-label="Новое наблюдение" title="Новое наблюдение" onClick={() => { tell(''); open('new') }}><Add size={22} /></Button>}
      empty={<Empty>Сейчас ни за чем не следим.</Empty>}>
      {form === 'new' || !current ? create : 'subject' in current ? form === 'edit' && current.status === 'waiting' ?
        <ObservationForm key={current.id + current.revision} generation={generation} item={current} done={item => saved(item, 'Изменения сохранены.')} cancel={() => open(undefined)} /> :
        <Details key={current.id} item={current} generation={generation} result={result} tell={tell} edit={() => { tell(''); open('edit') }} card={data.cards.find(card => card.hit.watchId === current.id && card.status === 'pending')?.id} /> :
        <Former item={current} create={() => open('new')} />}
    </ListDetail>
    {over.length > 0 && (ended || shown === active) && <Button variant="text" className="watch-ended" aria-expanded={ended} onClick={() => showEnded(!ended)}>
      {ended ? 'Скрыть завершённые' : 'Показать завершённые: ' + over.length}</Button>}
    {recorded}
  </>
}

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)
const formerName = ({ source, project, target }: WatchView) => watchSources[source] + ' · ' + (project === 'messages' ? 'переписка' : target)
function row(item: ObservationView | WatchView): ListItem {
  if (!('subject' in item)) return { id: item.id, label: formerName(item), note: 'Закрыто' }
  const value = lastValue(item)
  if (item.status !== 'waiting') return { id: item.id, label: item.title, note: [watchLabels[item.status], value].filter(Boolean).join(' · ') }
  return { id: item.id, label: item.title,
    note: item.error ? <span className="watch-trouble">{troubleLabels[item.error]}{item.nextAt && ' · снова ' + nearTime(item.nextAt)}</span> :
      item.checkedAt ? sentence([value, nearTime(item.checkedAt)].filter(Boolean).join(' · ')) : 'Читаем впервые' }
}

/** «5 минут назад» gets older while the person looks. */
function useNow() {
  const [, tick] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => tick(value => value + 1), 30_000)
    return () => clearInterval(timer)
  }, [])
}

function Details({ item, generation, card, edit, result, tell }: {
  item: ObservationView; generation: number; card?: string; edit: () => void; result: string; tell: (text: string) => void
}) {
  const [readings, set] = useState<ObservationReading[]>()
  const [busy, wait] = useState<'check' | 'stop'>()
  const [failed, fail] = useState('')
  const openAddress = useContext(OpenAddress)
  const { id, revision, subject, rule, error, status, checkedAt, nextAt } = item
  useEffect(() => {
    let live = true
    window.flow!.watches.readings({ generation, id }).then(value => { if (live) set(value) }, () => { if (live) set([]) })
    return () => { live = false }
  }, [generation, id, revision, checkedAt, error, status])
  async function act(kind: 'check' | 'stop') {
    if (busy || !window.flow) return
    wait(kind); fail(''); tell('')
    try {
      if (kind === 'stop') { await window.flow.watches.cancel({ generation, id, revision }); tell('Больше не следим.') }
      else {
        const answer = await window.flow.watches.check({ generation, id })
        if (!answer.ok) fail(refusalText[answer.reason])
        else if (!answer.item.error) tell('Прочитано только что.')
      }
    } catch { fail('Не получилось. Повторите попытку.') } finally { wait(undefined) }
  }
  const waiting = status === 'waiting', link = subjectLink(subject), process = item.creator === 'process'
  return <article className="watch-details" aria-label={item.title}>
    <header>
      <h2>{item.title}</h2>
      <ObservedAddress kind={subject.kind} shown={subjectText(subject)} link={link} login={usesLogin(subject)} />
    </header>
    {waiting && error && <Notice kind="warning" action={error === 'signin' && link && openAddress && <Button variant="text" onClick={() => openAddress(link)}>Открыть и войти</Button>}>{troubleText(item)}</Notice>}
    <div className="watch-summary">
      <p>Когда сообщить: {whenText(rule)}{item.repeat && ', каждый раз'}.</p>
      {item.action.kind === 'run' && <p>На карточке предложить процесс <a href={'#/processes?workflow=' + encodeURIComponent(item.action.id)}>{item.action.id}</a>.</p>}
      {waiting ? <p>Читаем {paceText(item.everyMinutes)}, до {shortDate(item.expiresAt)}.{nextAt && ' Следующий раз — ' + nearTime(nextAt) + '.'}</p> : <p>{watchLabels[status]}.</p>}
      {item.creator !== 'user' && <p>{process ? 'Этого ждёт прогон процесса.' : 'Предложил агент в чате, разрешили вы.'} {item.runId && <a href={'#/processes?run=' + item.runId}>Открыть прогон</a>}</p>}
    </div>
    {(waiting || card) && <div className="watch-actions">
      {waiting && <Button variant="tonal" disabled={!!busy} onClick={() => void act('check')}>{busy === 'check' ? 'Читаем…' : 'Проверить сейчас'}</Button>}
      {waiting && !process && <Button variant="text" disabled={!!busy} onClick={edit}>Изменить</Button>}
      {waiting && <Button variant="text" disabled={!!busy} onClick={() => void act('stop')}>{process ? 'Снять и остановить прогон' : 'Снять'}</Button>}
      {card && <a href={'#/inbox?item=' + card}>Открыть карточку</a>}
    </div>}
    {failed && <Notice kind="error">{failed}</Notice>}
    {result && <p className="observe-note" role="status">{result}</p>}
    {!!readings?.length && <section className="watch-readings" aria-label="Что прочитано"><h3>Что прочитано</h3>
      <ol>{readings.map(reading => <Reading key={reading.seq} reading={reading} />)}</ol>
    </section>}
  </article>
}
function Reading({ reading }: { reading: ObservationReading }) {
  const line = readingLine(reading)
  return <li data-outcome={reading.outcome}>
    <time dateTime={reading.at}>{shortDate(reading.at)}</time>
    <div><span>{line || reading.title}</span>{reading.outcome !== 'changed' && <small>{outcomeText(reading.outcome)}</small>}
      {reading.start.length > 160 && <details><summary>Весь текст</summary><pre tabIndex={0}>{reading.start}</pre></details>}</div>
  </li>
}
function Former({ item, create }: { item: WatchView; create: () => void }) {
  return <article className="watch-details" aria-label={formerName(item)}>
    <h2>{formerName(item)}</h2>
    <p>Это наблюдение работало через подключение, которого больше нет, и закрыто. Поставьте новое по ссылке: подключать ничего не нужно.</p>
    <div className="watch-actions"><Button variant="tonal" onClick={create}>Новое наблюдение</Button></div>
  </article>
}
