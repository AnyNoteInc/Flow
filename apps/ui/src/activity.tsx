import { useEffect, useRef, useState } from 'react'
import { Button, Card, Chip, Option, Select } from '@flow/design-system'
import { commChannel, activityLabels, type ActivityQuery, type ActivityReport, type DayReport } from '@flow/shared'
import { ActivityMap } from './activity-map'
import { dateLabel, padded, today, yearStart, type Selection } from './activity-calendar'
import { ArrowRight, Bot, Clock, Inbox, Logs, Monitor, X } from './icons'
import { sourceLabels, elapsed } from './queue-display'
import { TeamActivity, useTeamOverview } from './team-overview'
import './activity.css'

const actors = { all: 'Всё', me: 'Я', agents: 'Агенты' }
const groups = { process: 'По процессам', repo: 'По репозиториям', agent: 'По агентам', channel: 'По каналам' }
const roles = { analyst: 'Аналитик', developer: 'Разработчик', tester: 'Тестировщик', reviewer: 'Ревьюер',
  process: 'Процесс', assistant: 'Помощник схемы', chat: 'Чат Codex' }
const channels = { ...sourceLabels, inbox: 'Входящие', settings: 'Настройки', desktop: 'Приложение', mcp: 'MCP' }
type Group = keyof typeof groups
type Who = keyof typeof actors

function label(group: Group, name: string) {
  if (!name) return { process: 'Вне процесса', repo: 'Без репозитория', channel: 'Без канала', agent: 'Без агента' }[group]
  if (group === 'agent' && Object.hasOwn(roles, name)) return roles[name as keyof typeof roles]
  if (group === 'channel' && Object.hasOwn(channels, name)) return channels[name as keyof typeof channels]
  if (group === 'process') return name === 'sentry-fix' ? 'Разбор ошибок' : name === 'engine-check' ? 'Проверка движка' : name
  return name
}
const duration = (time: number) => time ? elapsed(time) : '0 с'
function Detail({ cell, who, close }: { cell: Selection; who: Who; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [data, set] = useState<DayReport>()
  const [error, fail] = useState(false)
  const [loading, busy] = useState(true)
  const [attempt, retry] = useState(0)
  const [cursor, next] = useState<DayReport['next']>()
  useEffect(() => {
    const element = dialog.current
    if (element && !element.open) element.showModal()
  }, [])
  useEffect(() => {
    let active = true
    busy(true)
    fail(false)
    window.flow!.activity.day({ ...cell, who, before: cursor }).then(page => {
      if (active) set(prev => !cursor || !prev ? page : { ...page, items: [...prev.items, ...page.items] })
    }, () => { if (active) fail(true) }).finally(() => { if (active) busy(false) })
    return () => { active = false }
  }, [cell, who, cursor, attempt])
  return <dialog ref={dialog} className="activity-detail" aria-label="События активности" onClose={close}>
    <header>
      <div><h2>{dateLabel(cell.date)}{cell.hour !== undefined && ' · ' + padded(cell.hour) + ':00'}</h2>
        <small>{actors[who]} · Время на этом компьютере</small></div>
      <Button variant="icon" aria-label="Закрыть события" onClick={() => dialog.current?.close()}><X /></Button>
    </header>
    <div className="activity-stream">
      {data?.items.map(item => <article key={item.key} data-kind={item.kind}>
        <div><strong>{activityLabels[item.kind]}</strong>
          <time dateTime={new Date(item.at).toISOString()}>{new Date(item.at).toLocaleTimeString('ru-RU')}</time></div>
        <small>{[item.agent ? roles[item.agent] : actors[item.actor],
          item.workflowId && label('process', item.workflowId), item.repo, item.channel && channels[item.channel],
          item.duration > 0 && duration(item.duration)].filter(Boolean).join(' · ')}</small>
        {item.historical && <Chip>Из журнала</Chip>}
        <footer>
          {item.itemId && <a href={(commChannel.safeParse(item.channel).success?'#/inbox/messages?item=':'#/inbox?item=') + item.itemId}><Inbox size={16} />Решение</a>}
          {item.runId && <a href={'#/processes?run=' + item.runId + (item.stepId ? '&step=' + item.stepId : '')}>
            Прогон <ArrowRight size={16} /></a>}
          {item.log && <a href={'#/logs?session=' + item.log.session + '&seq=' + item.log.seq}><Logs size={16} />Строка журнала</a>}
        </footer>
      </article>)}
      {loading && <p role="status">Загружаем события…</p>}
      {error ? <div role="alert">Не удалось прочитать события. <Button onClick={() => retry(i => i + 1)}>Повторить</Button></div> :
        data?.next && <Button disabled={loading} onClick={() => next(data.next)}>Ещё события</Button>}
      {data && !data.items.length && <p>За выбранное время нет сохранённых действий.</p>}
    </div>
  </dialog>
}

function Summary({ report }: { report: ActivityReport }) {
  const row = report.totals
  return <section className="activity-totals" aria-label="Итоги за год">
    <div><span>Действия</span><strong>{row.count.toLocaleString('ru-RU')}</strong>
      <small>Отменено прогонов · {row.cancelled}</small></div>
    <div><span><Bot size={18} />Успешные прогоны</span><strong>{row.completed}</strong>
      <small>Ошибок&nbsp;{row.failed} · Прервано&nbsp;{row.interrupted}</small></div>
    <div><span><Inbox size={18} />Одобрено</span><strong>{row.approve}</strong>
      <small>Отклонено&nbsp;{row.reject} · Возвращено&nbsp;{row.return}</small></div>
    <div><span><Clock size={18} />Ждали решения</span><strong>{duration(row.waitMs)}</strong>
      <small>Правок во «Входящих» · {row.edit}</small></div>
    <div><span><Monitor size={18} />Экран агента</span><strong>{duration(row.screenMs)}</strong>
      <small>Без времени перехвата</small></div>
  </section>
}

function Breakdown({ report, group, change }: { report: ActivityReport; group: Group; change: (value: Group) => void }) {
  const row = report.totals
  return <Card className="activity-breakdown" aria-label="Разбивка за год">
    <header><h2>Результаты</h2>
      <Select aria-label="Разбивка" value={group} onChange={next => change(next as Group)}>
        {Object.entries(groups).map(([id, name]) => <Option key={id} value={id}>{name}</Option>)}
      </Select>
    </header>
    <div className="activity-pills">
      <Chip>MR · {row.mr}</Chip><Chip>Черновики · {row.draft}</Chip><Chip>Отправлено · {row.sent}</Chip>
      <Chip>Расход токенов · Нет данных</Chip>
    </div>
    {report.groups.length > 0 ? <div className="activity-scroll">
      <table><thead><tr>{['Группа', 'Действия', 'Успех', 'Ошибки и сбои', 'Одобрено', 'Отклонено', 'Правки', 'Черновики', 'MR', 'Ответы', 'Ждали решения', 'Ждали ответа', 'Экран']
        .map(col => <th key={col} scope="col">{col}</th>)}</tr></thead>
        <tbody>{report.groups.map(({ group: name, totals }) => <tr key={name}>
          <th scope="row">{label(group, name)}</th><td>{totals.count}</td><td>{totals.completed}</td>
          <td>{totals.failed + totals.interrupted}</td><td>{totals.approve}</td><td>{totals.reject}</td>
          <td>{totals.edit}</td><td>{totals.draft}</td><td>{totals.mr}</td><td>{totals.sent}</td><td>{duration(totals.waitMs)}</td><td>{duration(totals.replyMs)}</td><td>{duration(totals.screenMs)}</td>
        </tr>)}</tbody>
      </table>
    </div> : <p>В этой группе пока нет действий.</p>}
    <p>Время учтено в день завершения интервала. Отправка ответов во внешние сервисы отключена.</p>
  </Card>
}

export function Activity({ available }: { available: boolean }) {
  const team = useTeamOverview()
  const [who, selectActor] = useState<Who>('all')
  const [group, selectGroup] = useState<Group>('process')
  const [cell, select] = useState<Selection>()
  const [view, show] = useState<{ query: ActivityQuery; report: ActivityReport }>()
  const [error, fail] = useState(false)
  const [attempt, retry] = useState(0)
  useEffect(() => {
    const api = window.flow
    if (!api || !available) return
    let serial = 0
    function load() {
      const ticket = ++serial
      const to = today()
      const query = { from: yearStart(to), to, who, groupBy: group }
      api!.activity.query(query).then(report => {
        if (ticket === serial) { show({ report, query }); fail(false) }
      }, () => { if (ticket === serial) fail(true) })
    }
    const stop = api.on('activity.changed', load)
    const timer = setInterval(load, 60_000)
    load()
    return () => { serial++; stop(); clearInterval(timer) }
  }, [who, group, available, attempt])
  if (!window.flow || !available) return <div className="activity-view">
    <Card>Карта активности недоступна в этом режиме.</Card>
    {team && <TeamActivity data={team} />}
  </div>
  return <div className="activity-view">
    <header>
      <div role="group" aria-label="Чьи действия" className="activity-toggle">
        {Object.entries(actors).map(([id, name]) => <Button key={id} variant="text" aria-pressed={id === who}
          onClick={() => selectActor(id as Who)}>{name}</Button>)}
      </div>
      <p>«Я» объединяет действия человека в этом локальном профиле при всех входах.</p>
    </header>
    {error ? <Card role="alert">Не удалось загрузить активность. <Button onClick={() => retry(i => i + 1)}>Повторить</Button></Card> :
      view?.query.who === who && view.query.groupBy === group ? <>
        <Summary report={view.report} />
        <ActivityMap query={view.query} report={view.report} select={select} />
        <Breakdown report={view.report} group={group} change={selectGroup} />
      </> : <p role="status">Собираем статистику…</p>}
    {team && <TeamActivity data={team} />}
    {cell && <Detail who={who} cell={cell} close={() => select(undefined)} />}
  </div>
}
