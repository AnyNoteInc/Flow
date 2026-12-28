import { useEffect, useState } from 'react'
import { Button, Dialog, Empty, Field, ListDetail, Menu, Notice, Row, Rows, Textarea } from '@flow/design-system'
import { addressShown } from '@flow/shared'
import type { AuthStatus, FlowApi, ServerCard, ServerDirectory, ServerDraft, ServerOutcome, ServerReason } from '@flow/shared'
import { MoreVertical } from './icons'
import { useOwnerGeneration } from './owner'
import { callerNames } from './setting-groups'
import { DetailBlock, UsageList, pickItem, useChosen, useExtensionUsage } from './extension-layout'
import { ServerTools, useServerRights } from './server-tools'
import './settings.css'

const statuses: Record<ServerCard['status'], string> = {
  on: 'Включён', off: 'Выключен', new: 'Не включён', changed: 'Изменился', key: 'Нужен ключ', signIn: 'Нужен вход', failed: 'Не отвечает',
}
/** What happened and what to do next. */
export const reasons: Record<ServerReason, string> = {
  account: 'Войдите в Codex и повторите.',
  stale: 'Сервер изменился, пока вы решали. Проверьте его параметры и повторите.',
  busy: 'Предыдущее действие с этим сервером ещё не закончилось. Подождите немного.',
  gateway: 'Служба подключений перезапускается. Подождите немного и повторите.',
  declined: 'Вы не подтвердили запуск. Сервер остался выключенным.',
  file: 'Не удалось изменить файл сервера. Проверьте его в папке mcp.',
  name: 'Сервер с таким именем уже есть. Выберите другое имя или замените его.',
  limit: 'Серверов уже 64. Удалите ненужный.',
  desktop: 'Этот сервер работает только в приложении Codex.',
  program: 'Программа не найдена. Установите её или укажите полный путь в команде.',
  folder: 'Папка запуска не найдена. Проверьте «cwd» в файле сервера.',
  exited: 'Программа завершилась сразу после запуска. Проверьте её параметры.',
  address: 'Адрес не найден. Проверьте его и подключение к сети или VPN.',
  refused: 'Сервер не отвечает. Проверьте адрес и повторите.',
  blocked: 'К этому адресу подключаться нельзя.',
  certificate: 'Сертификат сервера не прошёл проверку. Обратитесь к тому, кто его поддерживает.',
  http: 'Сервер ответил ошибкой. Повторите позже.',
  timeout: 'Сервер не ответил вовремя. Повторите попытку.',
  protocol: 'По этому адресу или команде отвечает не MCP-сервер.',
  tooLarge: 'Ответ сервера слишком большой.',
  noTools: 'Сервер подключён, но не дал ни одного инструмента.',
  notListed: 'Сервер больше не предлагает этот инструмент.',
  key: 'Серверу нужен ключ. Введите его ниже.',
  keyFormat: 'Ключ скопирован не полностью или с лишними знаками. Вставьте его ещё раз.',
  rejected: 'Сервер не принял ключ. Введите другой.',
  signIn: 'Серверу нужен вход. Он откроется в браузере.',
  registration: 'Сервер не даёт приложению войти самостоятельно. Попросите у администратора ключ.',
  browser: 'Не удалось открыть страницу входа. Повторите вход.',
  vault: 'Связка ключей не ответила. Разблокируйте её и повторите.',
}
const origins = { user: 'Ваш сервер', 'built-in': 'Встроенный', team: 'Из набора команды', repo: 'Из репозитория' }
const running = (card: ServerCard) => ['on', 'key', 'signIn', 'failed'].includes(card.status)
const refOf = ({ path, revision, digest }: ServerCard) => ({ path, revision, digest })

/** Stands for all the servers in what the person did last. */
const all = '*'
type Refusal = { path?: string; reason: ServerReason; detail?: string }
type Api = Pick<FlowApi, 'on' | 'mcp'>
/** Subscribe first, then read; only the latest answer is published. */
export function observeServers(api: { on: Api['on']; mcp: Pick<Api['mcp'], 'list'> }, generation: number, publish: (directory: ServerDirectory | 'error') => void) {
  let latest = 0
  const refresh = () => {
    const request = ++latest
    void api.mcp.list({ generation }).then(value => { if (request === latest) publish(value) }, () => { if (request === latest) publish('error') })
  }
  const stop = api.on('mcp.changed', refresh)
  refresh()
  return () => { latest++; stop() }
}
/** The servers and what the person did with them. Every action answers with the list as it is after it. */
function useServers(api: Api, generation: number) {
  const [directory, set] = useState<ServerDirectory | 'error'>()
  const [busy, wait] = useState<string[]>([])
  const [refusal, refuse] = useState<Refusal>()
  const [attempt, retry] = useState(0)
  useEffect(() => observeServers(api, generation, set), [api, generation, attempt])
  async function act(path: string, run: () => Promise<ServerOutcome>) {
    wait(items => [...items, path])
    refuse(undefined)
    let outcome: ServerOutcome | undefined
    try { outcome = await run() } catch { /* The gate refused the call itself. */ }
    wait(items => items.filter((item, index) => index !== items.indexOf(path)))
    if (outcome) set(outcome.directory)
    else refuse({ path, reason: 'stale' })
    if (outcome && !outcome.ok) refuse({ path, reason: outcome.reason, detail: outcome.detail })
    return outcome
  }
  return { directory, busy, refusal, act, retry: () => { set(undefined); retry(attempt + 1) } }
}
type Servers = ReturnType<typeof useServers>

/** `label` is the name in the file. Without one the person says which header carries the key; almost always it is the usual one. */
function KeyForm({ label, disabled, save }: { label?: string; disabled: boolean; save: (key: { value: string; label?: string; header?: string }) => void }) {
  const [value, set] = useState('')
  const [header, name] = useState('Authorization')
  const wrong = !label && !/^[A-Za-z][\w-]{0,63}$/.test(header.trim())
  return <form className="server-key" onSubmit={event => {
    event.preventDefault()
    if (!value.trim() || wrong) return
    save({ value, ...(label ? { label } : { header: header.trim() }) })
    set('')
  }}>
    <Field type="password" autoComplete="off" aria-label={label ? 'Ключ ' + label : 'Ключ'} placeholder={label ?? 'Ключ'} value={value} disabled={disabled}
      onChange={event => set(event.target.value)} />
    <Button type="submit" variant="primary" disabled={disabled || !value.trim() || wrong}>Сохранить ключ</Button>
    {!label && <details><summary>Другой заголовок</summary>
      <Field aria-label="Заголовок ключа" aria-invalid={wrong} value={header} disabled={disabled} spellCheck={false} onChange={event => name(event.target.value)} />
    </details>}
  </form>
}

/** The reason of the last action goes first: the card keeps only what the server itself said. */
export function ServerNotice({ card, refusal }: { card: ServerCard; refusal?: Refusal }) {
  const missing = !card.reason && card.keys.some(key => !key.saved)
  const { reason, detail }: Partial<Refusal> = refusal ?? (missing ? { reason: 'key' } : card)
  if (!reason) return card.status === 'changed' ? <Notice kind="warning">Подключение или его программа изменились. Включите сервер снова: сначала покажем, что в нём теперь.</Notice> : null
  const asks = ['key', 'signIn', 'declined', 'desktop'].includes(reason)
  return <Notice kind={asks ? 'info' : 'error'}>{reasons[reason]}{detail && <><br /><code>{detail}</code></>}</Notice>
}

/** One main button for the state the server is in; whatever else can be done stands in the menu. */
function ServerHead({ api, generation, card, servers, removed }: { api: Api; generation: number; card: ServerCard; servers: Servers; removed: () => void }) {
  const [leaving, leave] = useState(false)
  const input = { ...refOf(card), generation }
  const { mcp } = api
  const busy = servers.busy.includes(card.path), on = running(card), alien = card.reason === 'desktop'
  const act = (run: () => Promise<ServerOutcome>) => servers.act(card.path, run)
  const connect = () => void act(() => mcp.connect(input))
  // Switching off waits for nothing, not even for a sign-in in the browser.
  const off = () => void act(() => mcp.disable(input))
  const missing = card.keys.filter(key => !key.saved)
  const refused = ['key', 'keyFormat', 'rejected'].includes(card.reason ?? '')
  const labels = alien ? [] : missing.length ? missing.map(key => key.label) : refused ? card.keys.length ? card.keys.map(key => key.label) : [undefined] : []
  /** The last key goes on to the connection by itself: the person asked for it by giving the key. */
  async function save(key: { value: string; label?: string; header?: string }) {
    const outcome = await act(() => mcp.setKey({ ...input, ...key }))
    const now = outcome?.ok && outcome.directory.items.find(item => item.path === card.path)
    if (now && !running(now) && now.keys.every(item => item.saved)) await act(() => mcp.connect({ ...refOf(now), generation }))
  }
  const main = alien || labels.length ? undefined :
    !on ? { label: card.status === 'changed' ? 'Включить снова' : 'Включить', run: connect } :
    card.status === 'signIn' ? { label: 'Войти', run: () => void act(() => mcp.authenticate({ ...input, action: 'signIn' })) } :
    card.status === 'failed' ? { label: 'Повторить', run: connect } : undefined
  const more = [
    ...(card.status === 'on' ? [{ label: 'Проверить связь', disabled: busy, onSelect: connect }] : []),
    ...(on && (main || labels.length) ? [{ label: 'Выключить', onSelect: off }] : []),
    ...(card.signedIn ? [{ label: 'Выйти', disabled: busy, onSelect: () => void act(() => mcp.authenticate({ ...input, action: 'signOut' })) }] : []),
    ...(card.origin.kind === 'user' ? [{ label: 'Удалить', danger: true, onSelect: () => leave(true) }] : []),
  ]
  const buttons = main ? <Button variant="primary" disabled={busy} onClick={main.run}>{main.label}</Button> :
    on && !labels.length && <Button variant="tonal" onClick={off}>Выключить</Button>
  return <>
    <header><h3>{card.title}</h3><span>{statuses[card.status]}</span>
      {!!more.length && <Menu label="Ещё" icon={<MoreVertical size={20} />} actions={more} />}</header>
    {card.origin.kind !== 'user' && <p className="extension-quiet">{origins[card.origin.kind]}{'key' in card.origin && ' ' + card.origin.key}</p>}
    <ServerNotice card={card} refusal={servers.refusal?.path === card.path ? servers.refusal : undefined} />
    {labels.map(label => <KeyForm key={label ?? ''} label={label} disabled={busy} save={key => void save(key)} />)}
    {(buttons || busy) && <div className="preference-actions">{buttons}{busy && <span className="extension-quiet" role="status">Подключаемся…</span>}</div>}
    {leaving && <Dialog title={'Удалить сервер «' + card.title + '»?'} onClose={() => leave(false)} actions={<>
      <Button variant="text" onClick={() => leave(false)}>Отмена</Button>
      <Button variant="primary" onClick={() => { leave(false); void act(() => mcp.remove(input)).then(outcome => { if (outcome?.ok) removed() }) }}>Удалить</Button>
    </>}><p>Файл сервера, его ключи и вход будут удалены.</p></Dialog>}
  </>
}

/** What the file of the server says: what runs, and where it may be used. */
export function ServerFacts({ card }: { card: ServerCard }) {
  return <dl className="extension-facts">
    <dt>{card.transport === 'http' ? 'Адрес' : 'Команда'}</dt><dd><code>{card.transport === 'http' ? addressShown(card.target) : card.target}</code></dd>
    {card.folder && <><dt>Папка запуска</dt><dd><code>{card.folder}</code></dd></>}
    {!!card.variables.length && <><dt>Переменные</dt><dd>{card.variables.join(', ')}</dd></>}
    <dt>Файл</dt><dd><code>{card.path}</code></dd>
    <dt>Кому доступен</dt><dd>{card.roles.map(role => callerNames[role]).join(', ') || 'Никому'}</dd>
    {!!card.projects.length && <><dt>Проекты</dt><dd>{card.projects.join(', ')}</dd></>}
    {!!card.workflows.length && <><dt>Процессы</dt><dd>{card.workflows.join(', ')}</dd></>}
    {!!card.removed.length && <><dt>Больше не предлагает</dt><dd>{card.removed.join(', ')}</dd></>}
  </dl>
}

type Draft = Extract<ServerDraft, { ok: true }>
/** Pasted text → what the core read in it → saving and the question of the system about each server. */
function AddServer({ api, generation, servers, close, added }: { api: Api; generation: number; servers: Servers; close: () => void; added: (path: string) => void }) {
  const [text, write] = useState('')
  const [drafts, show] = useState<ServerDraft[]>()
  const [names, name] = useState<Record<number, string>>({})
  const [keys, key] = useState<Record<string, string>>({})
  const [replace, agree] = useState<ServerReason>()
  const [message, tell] = useState('')
  const [busy, wait] = useState(false)
  const good = (drafts ?? []).flatMap((draft, index) => draft.ok ? [{ draft, index }] : [])
  async function inspect() {
    wait(true)
    tell('')
    try {
      const answer = await api.mcp.inspect({ generation, text })
      if (answer.message) tell(answer.message)
      if (answer.servers.length) show(answer.servers)
    } catch { tell('Не удалось прочитать параметры. Проверьте текст и повторите.') } finally { wait(false) }
  }
  async function save() {
    wait(true)
    tell('')
    const chosen = good.map(({ draft, index }) => {
      const typed = Object.fromEntries(draft.keys.flatMap(({ label }) => { const value = keys[index + ' ' + label]?.trim(); return value ? [[label, value]] : [] }))
      return { index, name: names[index]?.trim() || draft.name, ...(Object.keys(typed).length && { keys: typed }), ...(replace && { replace: true as const }) }
    })
    try {
      const outcome = await api.mcp.save({ generation, text, servers: chosen })
      if (!outcome.ok) {
        if (outcome.reason === 'name') agree('name')
        tell(reasons[outcome.reason])
        return
      }
      const paths = outcome.paths ?? []
      close()
      if (paths[0]) added(paths[0])
      let { directory } = outcome
      for (const path of paths) {
        const card = directory.items.find(item => item.path === path)
        if (card && card.keys.every(item => item.saved)) directory = (await servers.act(path, () => api.mcp.connect({ ...refOf(card), generation })))?.directory ?? directory
      }
    } catch { tell(reasons.file) } finally { wait(false) }
  }
  const field = ({ draft, index }: { draft: Draft; index: number }) => <Rows key={index}>
    <Row label="Имя"><Field aria-label={'Имя сервера ' + draft.name} value={names[index] ?? draft.name} disabled={busy}
      onChange={event => { name({ ...names, [index]: event.target.value }); agree(undefined) }} /></Row>
    <Row label={draft.transport === 'http' ? 'Адрес' : 'Команда'} hint={<code>{draft.transport === 'http' ? addressShown(draft.target) : draft.target}</code>} />
    {draft.keys.filter(item => !item.given).map(({ label }) => <Row key={label} label={'Ключ ' + label}>
      <Field type="password" autoComplete="off" aria-label={'Ключ ' + label} value={keys[index + ' ' + label] ?? ''} disabled={busy}
        onChange={event => key({ ...keys, [index + ' ' + label]: event.target.value })} /></Row>)}
  </Rows>
  return <Dialog title="Добавить сервер" wide busy={busy} onClose={close} onSubmit={() => void (drafts ? save() : inspect())} actions={<>
    {drafts && <Button type="button" variant="text" disabled={busy} onClick={() => { show(undefined); tell(''); agree(undefined) }}>Назад</Button>}
    <Button type="submit" variant="primary" disabled={busy || (drafts ? !good.length : !text.trim())}>{!drafts ? 'Далее' : replace ? 'Заменить' : 'Добавить'}</Button>
  </>}>
    {!drafts ? <Textarea aria-label="Адрес, команда или настройки сервера" rows={8} value={text} disabled={busy} spellCheck={false}
      placeholder={'https://mcp.example.com/mcp\nnpx -y пакет\nили блок настроек из Codex, Claude или Cursor'} onChange={event => write(event.target.value)} /> :
      <>{good.map(field)}{drafts.map((draft, index) => !draft.ok && <Notice key={index} kind="error">{draft.name}. {draft.message}</Notice>)}</>}
    {message && <Notice kind="error">{message}</Notice>}
  </Dialog>
}

/** Servers the person has never agreed to: the files of an earlier version, or put there by hand. One that changed since is asked about by itself. */
export const untried = (items: readonly ServerCard[]) => items.filter(card => !card.agreed && card.status !== 'changed' && card.reason !== 'desktop')

function ServersList({ api, generation }: { api: Api; generation: number }) {
  const servers = useServers(api, generation)
  const rights = useServerRights(api, generation)
  const { usersOf } = useExtensionUsage(generation)
  const [chosen, choose] = useChosen()
  const [adding, add] = useState(false)
  const { directory, refusal } = servers
  if (!directory) return <p role="status">Загружаем серверы…</p>
  if (directory === 'error') return <Notice kind="error" action={<Button variant="text" onClick={servers.retry}>Повторить</Button>}>Не удалось прочитать список серверов.</Notice>
  // The name of the file is the address of a server: two layers may hold servers of one name.
  const items = directory.items.map(card => ({ id: card.path, label: card.title, state: statuses[card.status], card }))
  // An older link names the server itself.
  const card = pickItem(items, items.find(item => item.label === chosen)?.id ?? chosen)?.card
  const plus = <Button variant="tonal" onClick={() => add(true)}>Добавить сервер</Button>
  const waiting = untried(directory.items), together = servers.busy.includes(all)
  const connectAll = () => void servers.act(all, () => api.mcp.connectAll({ generation, servers: waiting.map(refOf) }))
  const users = card && usersOf(value => value.servers.find(server => server.name === card.name)?.users)
  return <section className="mcp-servers" aria-label="Внешние MCP-серверы">
    {directory.errors.map((issue, index) => <Notice key={issue.path + index} kind="error"><code>{issue.path}</code>, строка {issue.line}. {issue.message}</Notice>)}
    {refusal?.path === all && refusal.reason !== 'declined' && <Notice kind="error">{reasons[refusal.reason]}</Notice>}
    {(waiting.length > 1 || together) && <Notice action={<Button variant="text" disabled={together} onClick={connectAll}>{together ? 'Включаем…' : 'Включить все'}</Button>}>
      Ещё не включены: {waiting.length}. Сначала покажем их команды и адреса.</Notice>}
    {!items.length ? <Empty action={plus}>Серверов пока нет.</Empty> :
      <ListDetail label="Серверы" items={items} selected={card?.path} onSelect={choose} actions={plus}>
        {card && <article key={card.path} className="extension-block" aria-label={'Сервер ' + card.title}>
          <ServerHead api={api} generation={generation} card={card} servers={servers} removed={() => choose('')} />
          {rights.failed && running(card) && <Notice kind="error" action={<Button variant="text" onClick={rights.retry}>Повторить</Button>}>
            {rights.failed === 'read' ? 'Не удалось прочитать права инструментов.' : 'Право не изменилось. Проверьте его и повторите.'}</Notice>}
          <ServerTools card={card} matrix={rights.matrix} busy={rights.busy} edit={change => void rights.edit(card, change)} />
          <details className="server-about"><summary>Подробности</summary>
            <ServerFacts card={card} />
            {users && <DetailBlock title="Кто пользуется"><UsageList users={users} /></DetailBlock>}
          </details>
        </article>}
      </ListDetail>}
    {adding && <AddServer api={api} generation={generation} servers={servers} close={() => add(false)} added={choose} />}
  </section>
}

export function McpServers({ account }: { account?: AuthStatus }) {
  const generation = useOwnerGeneration()
  const api = window.flow
  if (!api) return null
  if (generation === undefined) return account && !account.available ? <Empty action={<a href="#/extensions/connections">Войти</a>}>Серверы доступны после входа в Codex.</Empty> : null
  return <ServersList key={generation} api={api} generation={generation} />
}
