import { useEffect, useState, type ReactNode } from 'react'
import { Badge, Button, Card, Chip, Field, Option, Select } from '@flow/design-system'
import { runId, type IndexedMemory, type MemoryPage, type MemoryScope } from '@flow/shared'
import { memoryFeedback, Remember, scopeLabel } from './memory-review'
import { useOwnerGeneration } from './owner'
import { ArrowRight, RefreshCw, Search, SquarePen, Trash2 } from './icons'
import './process-memory.css'

type Area = MemoryScope['kind']
const names: Record<Area, string> = {
  user: 'Мои предпочтения', workflow: 'Процессы', agent: 'Роли', repo: 'Репозитории', people: 'Люди и каналы', team: 'Команда', topic: 'Дела',
}
const categories = { fact: 'Факт', lesson: 'Урок', preference: 'Предпочтение' }
const formatDate = (value: string) => new Date(value).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' })
const sourceNames = { message:'Правка ответа',run: 'Прогон', step: 'Шаг', log: 'Журнал', inbox: 'Входящие', chat: 'Чат', mail: 'Учебная почта',
  file: 'Файл', cleanup: 'Уборка' }

function Source({ row }: { row: IndexedMemory }) {
  const { source } = row.entry
  const target = ['message','step', 'run', 'log'].includes(source.kind) ||
    (source.kind === 'mail' && runId.safeParse(source.id).success) ||
    (source.kind === 'chat' && !['manual', 'personal'].includes(source.id))
  const link = source.kind==='message' ? '#/inbox/messages?item='+source.id : source.seq ? '#/logs?session=' + source.session + '&seq=' + source.seq :
    '#/processes?run=' + source.id + (source.step ? '&step=' + source.step : '')
  const label = source.id === 'manual' ? 'Вручную' : source.id === 'personal' ? 'Память Codex' :
    sourceNames[source.kind] + ' · ' + source.id.slice(0, 8)
  return target ? <a href={link}>{label}</a> : <span>{label}</span>
}

function Entry({ row, generation, notify }: {
  row: IndexedMemory; generation: number; notify: (text: string) => void
}) {
  const { entry, revision } = row
  const { id, scope, expiresAt, confirmedAt } = entry
  const [open, set] = useState<'view' | 'edit' | 'forget'>('view')
  const [text, change] = useState(entry.text)
  const [until, date] = useState(expiresAt?.slice(0, 10) ?? '')
  const [busy, wait] = useState(false)
  const [error, fail] = useState(false)
  const expired = expiresAt && Date.parse(expiresAt) <= Date.now()
  async function save(action: 'edit' | 'pin' | 'forget') {
    if (!window.flow || busy) return
    wait(true)
    fail(false)
    try {
      const result = action === 'forget' ? await window.flow.memory.forget({ generation, input: { id, revision } }) :
        await window.flow.memory.update({ generation, input: {
        id, revision, text: action === 'edit' ? text.trim() : entry.text,
        pinned: action === 'pin' ? !entry.pinned : entry.pinned,
        expiresAt: action === 'edit' && until !== (expiresAt?.slice(0, 10) ?? '') ? (until ? until + 'T23:59:59.999Z' : null) : expiresAt,
      } })
      if (!result.ok) { fail(true); return }
      set('view')
      notify(action === 'forget' ? 'Запись удалена из файла и поиска.' : 'Изменения сохранены.')
    } catch { fail(true) }
    finally { wait(false) }
  }
  return <article className="note-entry" aria-label={scopeLabel(scope)}>
    <header><Chip>{scopeLabel(scope)}</Chip><span>{categories[entry.category]}</span>
      {entry.pinned && <Chip>Закреплено</Chip>}
      {expiresAt && <span>{expired ? 'Срок истёк' : 'До ' + expiresAt.slice(0, 10)}</span>}
    </header>
    {open === 'edit' ? <div className="note-fields">
      <label>Текст заметки<textarea value={text} maxLength={1200} rows={3} onChange={e => change(e.target.value)} /></label>
      <label>Действует по дату включительно (UTC)<Field type="date" value={until} onChange={e => date(e.target.value)} /></label>
    </div> : <p>{entry.text}</p>}
    <div className="note-meta"><Source row={row} /><span>{entry.confirmedBy === 'rule' ? 'Принято по правилу' : 'Принято'} {formatDate(confirmedAt)}</span>
      {row.lastUsed && row.lastRun ? <a href={'#/processes?run=' + row.lastRun}>Последний прогон · {formatDate(row.lastUsed)}</a> :
        <span>Нет данных об использовании</span>}</div>
    {error && <p role="alert">Проверьте текст и обновите список. Возможно, файл изменился.</p>}
    {open === 'forget' && <p>Удалить заметку из Markdown и поиска? В истории останется отметка о действии.</p>}
    {scope.kind !== 'team' && <footer>{open === 'view' ? <>
      <Button variant="text" disabled={busy} onClick={() => { change(entry.text); date(expiresAt?.slice(0, 10) ?? ''); set('edit') }}>
        <SquarePen size={17} />Изменить</Button>
      <Button variant="text" disabled={busy} onClick={() => void save('pin')}>{entry.pinned ? 'Открепить' : 'Закрепить'}</Button>
      <Button variant="text" disabled={busy} onClick={() => set('forget')}><Trash2 size={17} />Забыть</Button>
    </> : <>
      <Button variant="primary" disabled={busy || (open === 'edit' && !text.trim())} onClick={() => void save(open)}>
        {open === 'edit' ? 'Сохранить' : 'Удалить заметку'}</Button>
      <Button disabled={busy} onClick={() => { set('view'); fail(false) }}>Отмена</Button>
    </>}</footer>}
  </article>
}

function NewNote({ generation, notify }: { generation: number; notify: (value: string) => void }) {
  const [kind, area] = useState<Area>('user')
  const [key, name] = useState('')
  const [text, edit] = useState('')
  const [busy, wait] = useState(false)
  const [error, fail] = useState(false)
  const keyed = kind !== 'user' && kind !== 'people'
  async function send() {
    if (!window.flow || busy) return
    wait(true)
    fail(false)
    try {
      const scope: MemoryScope = kind === 'user' || kind === 'people' ? { kind } : { kind, key: key.trim() }
      const result = await window.flow.memory.suggest({ generation, origin: { kind: 'manual', scope }, text: text.trim() })
      notify(memoryFeedback[result])
      edit('')
    } catch { fail(true) }
    finally { wait(false) }
  }
  return <div className="note-fields">
    <label>Область заметки<Select value={kind} onChange={next => area(next as Area)}>
      {Object.entries(names).filter(([id]) => id !== 'topic').map(([id, name]) => <Option key={id} value={id}>{name}</Option>)}</Select></label>
    {keyed && <label>Идентификатор<Field maxLength={40} placeholder={kind === 'agent' ? 'developer' :
      kind === 'workflow' ? 'sentry-fix' : 'billing-api'} value={key} onChange={event => name(event.target.value)} /></label>}
    <label>Новая заметка<textarea maxLength={1200} rows={3} placeholder="Что пригодится в следующем прогоне?"
      value={text} onChange={event => edit(event.target.value)} /></label>
    {error && <p role="alert">Проверьте область, идентификатор и текст заметки.</p>}
    <Button variant="primary" disabled={busy || !text.trim() || (keyed && !key.trim())} onClick={() => void send()}>
      Предложить во «Входящие» <ArrowRight size={18} /></Button>
  </div>
}

function Library({ generation, target }: { generation: number; target: string | null }) {
  const [page, show] = useState<MemoryPage>()
  const [query, search] = useState('')
  const [kind, select] = useState<Area | 'all'>('all')
  const [offset, skip] = useState(0)
  const [version, refresh] = useState(0)
  const [message, notify] = useState('')
  const [failed, fail] = useState(false)
  const [adding, add] = useState(false)
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let serial = 0
    function load() {
      const request = ++serial
      const text = query.trim()
      const requestArgs = { generation, offset, id: target ?? undefined, kind: kind === 'all' ? undefined : kind }
      const result = text ? api!.memory.search({ ...requestArgs, text }) : api!.memory.list(requestArgs)
      void result.then(next => { if (serial === request) { show(next); fail(false) } },
        () => { if (serial === request) { show(undefined); fail(true) } })
    }
    const stops = [api.on('memory.changed', load), api.on('settings.accessChanged', load)]
    const timer = setTimeout(load, query ? 160 : 0)
    return () => { serial++; clearTimeout(timer); stops.forEach(stop => stop()) }
  }, [generation, query, version, kind, target, offset])
  const items = page?.items.filter(({ entry }) => (!target || entry.id === target) &&
    (kind === 'all' || entry.scope.kind === kind)) ?? []
  function done(result: string) { notify(result); add(false) }
  return <div className="process-notes">
    <Card className="note-areas">
      <h2>Области</h2>
      <nav aria-label="Области памяти">
        <Button variant={kind === 'all' ? 'tonal' : 'text'} aria-pressed={kind === 'all'} onClick={() => { select('all'); skip(0) }}>Все записи</Button>
        {(Object.keys(names) as Area[]).map(key =>
          <Button key={key} variant={kind === key ? 'tonal' : 'text'} aria-pressed={kind === key}
            onClick={() => { select(key); skip(0) }}>{names[key]}</Button>)}
      </nav>
      <a className="note-pending" href="#/inbox">На проверке <Badge>{page?.pending ?? 0}</Badge></a>
    </Card>
    <Card className="note-content">
      <header>
        <label><Search size={18}/><Field type="search" aria-label="Поиск в памяти" placeholder="Поиск в памяти"
          maxLength={240} value={query} onChange={e => { search(e.target.value); skip(0) }} /></label>
        <Button variant="icon" aria-label="Обновить заметки" onClick={() => refresh(n => n + 1)}><RefreshCw size={20} /></Button>
        <Button variant="primary" aria-expanded={adding} onClick={() => { add(!adding); notify('') }}>
          {adding ? 'Закрыть' : 'Добавить заметку'}</Button>
      </header>
      {target && <a href="#/memory?tab=processes">Все заметки процесса</a>}
      {adding && <NewNote generation={generation} notify={done} />}
      {message && <p role="status">{message}</p>}
      {!!page?.problems.length && <p role="alert">Проверьте файлы памяти: {[...new Set(page.problems.map(item => item.file))].join(', ')}.</p>}
      {failed ? <p role="alert">Память недоступна. Проверьте профиль и обновите список.</p> :
        !page ? <p>Читаем записи…</p> : items.length === 0 ? <div className="note-empty">
          <h2>{query || target ? 'Запись не найдена' : 'Здесь появятся заметки'}</h2>
          <p>{query || target ? 'Проверьте запрос или выберите другую область.' :
            'Предложите заметку здесь или выберите «Запомнить» у шага прогона. Проверьте её во «Входящих».'}</p>
        </div> : items.map(row => <Entry key={row.entry.id + row.revision} generation={generation} row={row} notify={notify} />)}
      {offset > 0 && <Button onClick={() => skip(Math.max(0, offset - 500))}>Предыдущие записи</Button>}
      {page && page.total > offset + page.items.length && <Button onClick={() => skip(offset + 500)}>Следующие записи</Button>}
    </Card>
  </div>
}

function PersonalNotes({ generation }: { generation: number }) {
  const [lines, set] = useState<string[]>()
  useEffect(() => {
    let active = true
    void window.flow?.memory.codex.notes({ generation }).then(data => { if (active) set(data) }, () => {})
    return () => { active = false }
  }, [generation])
  if (!lines?.length) return null
  return <Card className="note-personal">
    <h2>Договорённости из личных чатов</h2>
    {lines.map(text => <div key={text}><p>{text}</p>
      <Remember generation={generation} origin={{ kind: 'codex' }} text={text} /></div>)}
    <p>В память процессов попадут только записи, которые вы подтвердите во «Входящих».</p>
  </Card>
}

export function Memory({ children, target, processes }: { children: ReactNode; target: string | null; processes: boolean }) {
  const generation = useOwnerGeneration()
  return <>
    <nav className="memory-sections" aria-label="Разделы памяти">
      <a href="#/memory" aria-current={!processes ? 'page' : undefined}>Codex</a>
      <a href="#/memory?tab=processes" aria-current={processes ? 'page' : undefined}>Процессы</a>
    </nav>
    {processes ? generation !== undefined ? <Library key={generation + (target ?? '')} generation={generation} target={target} /> :
      <Card className="note-personal">Для памяти процессов нужен доступ к учебному профилю.</Card> :
      <>{children}{generation !== undefined && <PersonalNotes key={generation} generation={generation} />}</>}
  </>
}
