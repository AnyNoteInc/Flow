import { useEffect, useState, type ReactNode } from 'react'
import { Button, Dialog, Empty, Field, ListDetail, Menu, Notice, Tabs, TabPanel } from '@flow/design-system'
import { scopeName, type IndexedMemory, type MemoryAreaRow, type MemoryPage, type MemoryScope } from '@flow/shared'
import { FolderOpen, MoreVertical, Pencil, Pin, PinOff, Search, Settings, Trash2 } from './icons'
import { Markdown } from './markdown'
import { CodexFound, CodexMemory } from './memory-codex'
import { areaName, failure, lastDay, problemText, refusals, shortDate, sourceOf, useMemoryAreas, type ReadyAreas } from './memory-data'
import { NoteDialog } from './memory-form'
import { MemoryBatchReview, MemoryReview, useMemoryCards } from './memory-review'
import { useGeneration } from './owner'
import './memory.css'

const tabs = [
  { id: 'all', label: 'Все' }, { id: 'topic', label: 'Дела' }, { id: 'user', label: 'Предпочтения' }, { id: 'workflow', label: 'Процессы' },
  { id: 'agent', label: 'Роли' }, { id: 'repo', label: 'Репозитории' }, { id: 'people', label: 'Люди' }, { id: 'codex', label: 'Память Codex' },
] as const
type Tab = typeof tabs[number]['id']
/** Parts that are made of several areas: they are chosen in a list. */
const listed: Partial<Record<Tab, { label: string; empty: string }>> = {
  topic: { label: 'Дела', empty: 'Дело собирает заметки об одном: почта, проект, переписка. Попросите агента в чате сохранить сводку или напишите сами.' },
  workflow: { label: 'Процессы', empty: 'Здесь появится то, что стоит помнить следующим запускам процесса.' },
  agent: { label: 'Роли', empty: 'Здесь появятся уроки агентов: что поправить в следующий раз.' },
  repo: { label: 'Репозитории', empty: 'Здесь появятся заметки о репозиториях: команды, особенности кода, частые ошибки.' },
}
const plain: Partial<Record<Tab, string>> = {
  all: 'Память пока пуста. Запишите, что стоит помнить, или попросите агента в чате сохранить сводку.',
  user: 'Напишите, как вам удобнее: стиль ответов, время, оформление. Это учтёт каждый процесс.',
  people: 'Запишите, кто за что отвечает и как лучше отвечать. Эти заметки видите только вы.',
}

/** What the address of the screen says. `tab=processes` is in links of earlier versions. */
export function placeOf(params: URLSearchParams) {
  const asked = params.get('tab') === 'processes' ? 'workflow' : params.get('kind')
  const tab: Tab = tabs.find(item => item.id === asked)?.id ?? 'all'
  return { tab, key: params.get('key'), id: params.get('id'), store: params.get('store'), file: params.get('file'), find: params.get('find') ?? undefined }
}
export const addressOf = (tab: Tab, key?: string) => tab === 'all' ? '#/memory' : '#/memory?' + new URLSearchParams({ kind: tab, ...(key && { key }) })
const placeTab = 'memory-content'

export function Memory({ params }: { params: URLSearchParams }) {
  const generation = useGeneration()
  const { areas, failed, retry } = useMemoryAreas(generation)
  if (failed) return <Notice kind="error" action={<Button variant="text" onClick={retry}>Повторить</Button>}>Не удалось открыть память.</Notice>
  if (!areas) return <p role="status">{window.flow ? 'Читаем память…' : 'Память доступна в настольном приложении.'}</p>
  if (areas.state !== 'ready') return <Empty action={<a href="#/extensions/connections">Перейти ко входу</a>}>
    {areas.state === 'signedOut' ? 'Память откроется после входа через ChatGPT.' :
      'Эта память принадлежит другому аккаунту ChatGPT. Войдите в него, чтобы её открыть.'}</Empty>
  return <Library key={generation} generation={generation!} areas={areas} params={params} />
}

function Library({ generation, areas: { areas, problems }, params }: { generation: number; areas: ReadyAreas; params: URLSearchParams }) {
  const place = placeOf(params)
  const { tab } = place
  const [query, search] = useState('')
  const [text, settle] = useState('')
  const [adding, add] = useState<{ area?: MemoryScope; text?: string }>()
  const [message, say] = useState<{ error?: boolean; text: string }>()
  const [reviewing, review] = useState(false)
  const { cards } = useMemoryCards(generation)
  useEffect(() => {
    const timer = setTimeout(() => settle(query.trim()), query.trim() ? 160 : 0)
    return () => clearTimeout(timer)
  }, [query])
  const address = params.toString()
  useEffect(() => say(undefined), [address, query])
  // A link to one matter, note or file opens it, also from the results of a search.
  const exact = !!(place.key || place.id || place.file)
  useEffect(() => { if (exact) { search(''); settle('') } }, [address, exact])
  const chosen = listed[tab] && (areas.find(row => row.scope.kind === tab && 'key' in row.scope && row.scope.key === place.key && row.count > 0) ??
    areas.filter(row => row.scope.kind === tab && row.count > 0).sort(newest)[0])
  // «Добавить заметку» starts with the part the person looks at.
  const area = chosen?.scope ?? (tab === 'topic' ? undefined : areas.find(row => row.scope.kind === tab)?.scope)
  function look(next: string) {
    search(next)
    // Results replace what was open: a file, one note or one area.
    if (next.trim() && exact) location.hash = addressOf(tab)
  }
  const openFolder = () => void window.flow!.memory.openFolder({ generation, place: 'flow' }).catch(() => say({ error: true, text: 'Не удалось открыть папку памяти.' }))
  const shared = { generation, areas, say }
  return <div className="memory">
    <div className="memory-bar">
      <label><Search size={20} aria-hidden /><Field type="search" aria-label="Поиск в памяти" placeholder="Поиск по всей памяти" maxLength={240}
        value={query} onChange={event => look(event.target.value)} /></label>
      <Button variant="primary" onClick={() => add({ area })}>Добавить заметку</Button>
      <Menu label="Ещё" icon={<MoreVertical size={20} />} actions={[
        { label: 'Открыть папку памяти', icon: <FolderOpen size={18} />, onSelect: openFolder },
        { label: 'Настройки памяти', icon: <Settings size={18} />, onSelect: () => { location.hash = '#/settings?group=memory' } },
      ]} />
    </div>
    <Tabs label="Что показать" panel={placeTab} items={tabs} selected={tab} onSelect={next => { location.hash = addressOf(next) }} />
    {!!cards.length && <Notice action={<Button variant="text" aria-expanded={reviewing} onClick={() => review(!reviewing)}>{reviewing ? 'Свернуть' : 'Показать'}</Button>}>
      Ждут решения · {cards.length}</Notice>}
    {reviewing && !!cards.length && <div className="memory-review">{cards.map(card => 'items' in card ?
      <MemoryBatchReview key={card.id + card.version} card={card} generation={generation} onResult={text => say({ text })} /> :
      <MemoryReview key={card.id + card.version} card={card} generation={generation} onResult={text => say({ text })} />)}</div>}
    {message && <Notice kind={message.error ? 'error' : 'info'}>{message.text}</Notice>}
    {!!problems.length && <details className="memory-problems"><summary>Прочитано не всё: проверьте файлы памяти</summary>
      <ul>{problems.map((item, index) => <li key={index}>{problemText(item)}</li>)}</ul>
      <Button variant="text" onClick={openFolder}><FolderOpen size={18} />Открыть папку памяти</Button></details>}
    <TabPanel id={placeTab} tab={tab}>
      {place.id && !text ? <Notes {...shared} filter={{ id: place.id }} empty={<Empty action={<a href="#/memory">Вся память</a>}>Этой заметки больше нет.</Empty>}
        header={<a href="#/memory">Вся память</a>} /> :
        text ? <>
          {tab !== 'codex' && <Notes key={tab} {...shared} filter={{ kind: tab === 'all' ? undefined : tab, text }}
            empty={<Empty>{tab === 'all' ? 'Среди заметок этого нет.' : 'В этом разделе ничего не нашлось.'}</Empty>} />}
          {(tab === 'all' || tab === 'codex') && <CodexFound generation={generation} text={text} only={tab === 'codex'} />}
        </> :
          tab === 'codex' ? <CodexMemory generation={generation} store={place.store} file={place.file} find={place.find} keep={text => add({ text })} /> :
            listed[tab] ? chosen ? <ListDetail label={listed[tab]!.label} selected={scopeName(chosen.scope)}
              items={areas.filter(row => row.scope.kind === tab && row.count > 0).sort(newest).map(row => ({ id: scopeName(row.scope), label: row.title, state: <span>{row.count}</span> }))}
              onSelect={id => { location.hash = addressOf(tab, id.slice(tab.length + 1)) }}>
              <Notes key={scopeName(chosen.scope)} {...shared} filter={{ kind: chosen.scope.kind, key: 'key' in chosen.scope ? chosen.scope.key : undefined }} within
                header={<><h2>{chosen.title}</h2>{chosen.closed && <small>Код этого репозитория не передаётся Codex, поэтому заметки видите только вы.</small>}</>} />
            </ListDetail> : <Empty>{listed[tab]!.empty}</Empty> :
              <Notes key={tab} {...shared} filter={{ kind: tab === 'all' ? undefined : tab }} within={tab !== 'all'}
                empty={<Empty>{plain[tab]}</Empty>} />}
    </TabPanel>
    {adding && <NoteDialog generation={generation} areas={areas} area={adding.area} text={adding.text} close={() => add(undefined)}
      saved={where => { add(undefined); say({ text: 'Сохранено: ' + where }) }} />}
  </div>
}
const newest = (a: MemoryAreaRow, b: MemoryAreaRow) => (b.changedAt ?? '').localeCompare(a.changedAt ?? '')

type Filter = { kind?: MemoryScope['kind']; key?: string; id?: string; text?: string }
type Say = (message: { error?: boolean; text: string }) => void
const step = 50
function Notes({ generation, areas, filter: { kind, key, id, text }, within, header, empty, say }: {
  generation: number; areas: readonly MemoryAreaRow[]; filter: Filter; /** All of one area: its name is above already. */ within?: boolean
  header?: ReactNode; empty?: ReactNode; say: Say
}) {
  const [data, show] = useState<{ rows: IndexedMemory[]; total: number; text?: string }>()
  const [failed, fail] = useState(false)
  const [limit, more] = useState(step)
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let serial = 0
    async function load() {
      const request = ++serial
      const rows: IndexedMemory[] = []
      try {
        let page: MemoryPage
        do {
          const query = { generation, kind, key, id, offset: rows.length }
          page = await (text ? api!.memory.search({ ...query, text }) : api!.memory.list(query))
          if (request !== serial) return
          rows.push(...page.items)
        } while (page.items.length && rows.length < Math.min(limit, page.total))
        show({ rows, total: page.total, text })
        fail(false)
      } catch { if (request === serial) fail(true) }
    }
    const stops = [api.on('memory.changed', () => void load()), api.on('settings.accessChanged', () => void load())]
    void load()
    return () => { serial++; stops.forEach(stop => stop()) }
  }, [generation, kind, key, id, text, limit])
  if (failed) return <Notice kind="error">Не удалось прочитать заметки. Откройте раздел ещё раз.</Notice>
  if (!data) return <p role="status">Читаем заметки…</p>
  if (!data.rows.length) return empty
  return <section className="notes" aria-label="Заметки">
    {header && <header>{header}</header>}
    {data.rows.slice(0, limit).map(row => <Note key={row.entry.id} row={row} generation={generation} areas={areas} within={within} say={say} />)}
    {data.total > limit && <Button variant="text" onClick={() => more(limit + step)}>Показать ещё {Math.min(step, data.total - limit)} из {data.total - limit}</Button>}
  </section>
}

function Note({ row, generation, areas, within, say }: { row: IndexedMemory; generation: number; areas: readonly MemoryAreaRow[]; within?: boolean; say: Say }) {
  const { entry: { id, scope, text, source, pinned, expiresAt, confirmedAt, confirmedBy }, revision, lastRun, lastUsed } = row
  const [open, set] = useState<'edit' | 'forget'>()
  const [busy, wait] = useState(false)
  const expired = !!expiresAt && Date.parse(expiresAt) <= Date.now()
  async function apply(action: 'pin' | 'forget') {
    if (busy) return
    wait(true)
    try {
      const { memory } = window.flow!
      const result = action === 'forget' ? await memory.forget({ generation, input: { id, revision } }) :
        await memory.update({ generation, input: { id, revision, text, expiresAt, pinned: !pinned } })
      set(undefined)
      say(result.ok ? { text: action === 'forget' ? 'Заметка забыта.' : pinned ? 'Заметка откреплена.' : 'Заметка закреплена: она стоит первой и всегда попадает агенту.' } :
        { error: true, text: refusals[result.reason] })
    } catch { say({ error: true, text: failure }) }
    finally { wait(false) }
  }
  const { label, href } = sourceOf(source)
  const kind = tabs.find(item => item.id === scope.kind)?.id
  return <article className="note" aria-label={areaName(scope, areas)}>
    <Markdown text={text} />
    {/* The notes of a team live in its repository and change there. */}
    {scope.kind !== 'team' && <Menu label="Действия с заметкой" icon={<MoreVertical size={18} />} disabled={busy} actions={[
      { label: 'Изменить', icon: <Pencil size={18} />, onSelect: () => set('edit') },
      { label: pinned ? 'Открепить' : 'Закрепить', icon: pinned ? <PinOff size={18} /> : <Pin size={18} />, onSelect: () => void apply('pin') },
      { label: 'Забыть', icon: <Trash2 size={18} />, danger: true, onSelect: () => set('forget') },
    ]} />}
    <footer>
      {pinned && <span><Pin size={16} aria-hidden />Закреплена</span>}
      {!within && (kind ? <a href={addressOf(kind, 'key' in scope ? scope.key : undefined)}>{areaName(scope, areas)}</a> : <span>{areaName(scope, areas)}</span>)}
      <span>{shortDate(confirmedAt)}, {href ? <a href={href}>{label}</a> : label}</span>
      {source.external === 'yes' && <span title="Текст пришёл из писем, со страниц, от программ или серверов. Агенты знают, что это не ваши слова.">Текст извне</span>}
      {confirmedBy === 'rule' && <span>Принята по правилу</span>}
      {expiresAt && <span>{expired ? 'Срок вышел ' : 'До '}{lastDay(expiresAt)}</span>}
      {lastUsed && lastRun && <a href={'#/processes?run=' + lastRun}>Пригодилась {shortDate(lastUsed)}</a>}
    </footer>
    {open === 'edit' && <NoteDialog generation={generation} areas={areas} row={row} close={() => set(undefined)}
      saved={() => { set(undefined); say({ text: 'Изменения сохранены.' }) }} />}
    {open === 'forget' && <Dialog title="Забыть заметку?" busy={busy} onClose={() => set(undefined)} actions={<>
      <Button variant="text" disabled={busy} onClick={() => set(undefined)}>Отмена</Button>
      <Button variant="primary" disabled={busy} onClick={() => void apply('forget')}>Забыть</Button></>}>
      <p>{text}</p><p>Она исчезнет из файла и поиска. Вернуть её нельзя.</p>
    </Dialog>}
  </article>
}
