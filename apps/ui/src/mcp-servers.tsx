import { useEffect, useState } from 'react'
import { Button, Dialog, Empty, Field, ListDetail, Notice, Row, Rows, Textarea } from '@flow/design-system'
import type { FlowApi, ServerCard, ServerDirectory, ServerDraft, ServerOutcome, ServerReason, ServerToolAccess } from '@flow/shared'
import { useOwnerGeneration } from './owner'
import { serverRoles } from './setting-groups'
import { DetailBlock, UsageList, pickItem, useChosen, useExtensionUsage } from './extension-layout'
import './settings.css'

const statuses: Record<ServerCard['status'], string> = {
  on: 'Включён', off: 'Выключен', new: 'Не включён', changed: 'Изменился', key: 'Нужен ключ', signIn: 'Нужен вход', failed: 'Не отвечает',
}
const access: Record<ServerToolAccess, string> = { read: 'Только читает', write: 'Меняет данные', unknown: 'Не сообщает, что делает' }
/** What happened and what to do next. */
export const reasons: Record<ServerReason, string> = {
  account: 'Войдите в Codex и повторите.',
  stale: 'Сервер изменился, пока вы решали. Проверьте его параметры и повторите.',
  busy: 'Предыдущее действие с этим сервером ещё не закончилось. Подождите немного.',
  gateway: 'Служба подключений остановилась. Перезапустите «Поток».',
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

function KeyForm({ label, disabled, save }: { label?: string; disabled: boolean; save: (value: string) => void }) {
  const [value, set] = useState('')
  return <form className="preference-actions" onSubmit={event => { event.preventDefault(); if (value.trim()) { save(value); set('') } }}>
    <Field type="password" autoComplete="off" aria-label={label ? 'Ключ ' + label : 'Ключ'} placeholder={label ?? 'Ключ'} value={value} disabled={disabled}
      onChange={event => set(event.target.value)} />
    <Button type="submit" variant="tonal" disabled={disabled}>Сохранить ключ</Button>
  </form>
}

/** The reason of the last action goes first: the card keeps only what the server itself said. */
export function ServerNotice({ card, refusal }: { card: ServerCard; refusal?: Refusal }) {
  const missing = !card.reason && card.keys.some(key => !key.saved)
  const { reason, detail }: Partial<Refusal> = refusal ?? (missing ? { reason: 'key' } : card)
  if (!reason) return card.status === 'changed' ? <Notice kind="warning">Команда или адрес изменились. Проверьте их и включите сервер снова.</Notice> : null
  const asks = ['key', 'signIn', 'declined', 'desktop'].includes(reason)
  return <Notice kind={asks ? 'info' : 'error'}>{reasons[reason]}{detail && <><br /><code>{detail}</code></>}</Notice>
}

function ServerActions({ api, generation, card, servers, removed }: { api: Api; generation: number; card: ServerCard; servers: Servers; removed: () => void }) {
  const [leaving, leave] = useState(false)
  const input = { ...refOf(card), generation }
  const { mcp } = api
  const busy = servers.busy.includes(card.path)
  const act = (run: () => Promise<ServerOutcome>) => servers.act(card.path, run)
  const missing = card.keys.filter(key => !key.saved)
  const refused = ['key', 'keyFormat', 'rejected'].includes(card.reason ?? '')
  const labels = missing.length ? missing.map(key => key.label) : refused ? card.keys.length ? card.keys.map(key => key.label) : [undefined] : []
  if (card.reason === 'desktop') return null
  return <>
    {labels.map(label => <KeyForm key={label ?? ''} label={label} disabled={busy} save={value => void act(() => mcp.setKey({ ...input, value, ...(label && { label }) }))} />)}
    <div className="preference-actions">
      {!running(card) && !missing.length && <Button variant="primary" disabled={busy} onClick={() => void act(() => mcp.connect(input))}>Включить</Button>}
      {card.status === 'signIn' && <Button variant="primary" disabled={busy} onClick={() => void act(() => mcp.authenticate({ ...input, action: 'signIn' }))}>Войти</Button>}
      {running(card) && <>
        {['on', 'failed'].includes(card.status) && <Button disabled={busy} onClick={() => void act(() => mcp.connect(input))}>Проверить</Button>}
        {/* Switching off waits for nothing, not even for a sign-in in the browser. */}
        <Button onClick={() => void act(() => mcp.disable(input))}>Выключить</Button>
      </>}
      {card.signedIn && <Button variant="text" disabled={busy} onClick={() => void act(() => mcp.authenticate({ ...input, action: 'signOut' }))}>Выйти</Button>}
      {card.origin.kind === 'user' && <Button variant="text" onClick={() => leave(true)}>Удалить</Button>}
    </div>
    {busy && <p className="extension-quiet" role="status">Подключаемся…</p>}
    {leaving && <Dialog title={'Удалить сервер «' + card.title + '»?'} onClose={() => leave(false)} actions={<>
      <Button variant="text" onClick={() => leave(false)}>Отмена</Button>
      <Button variant="primary" onClick={() => { leave(false); void act(() => mcp.remove(input)).then(outcome => { if (outcome?.ok) removed() }) }}>Удалить</Button>
    </>}><p>Файл сервера, его ключи и вход будут удалены.</p></Dialog>}
  </>
}

/** What the server may do, from its file. */
export function ServerRights({ card }: { card: Pick<ServerCard, 'roles' | 'projects' | 'workflows'> }) {
  return <dl className="extension-facts">
    <dt>Роли</dt><dd>{card.roles.map(role => serverRoles[role]).join(', ') || 'Не выданы'}</dd>
    {!!card.projects.length && <><dt>Проекты</dt><dd>{card.projects.join(', ')}</dd></>}
    {!!card.workflows.length && <><dt>Процессы</dt><dd>{card.workflows.join(', ')}</dd></>}
  </dl>
}

export function ServerFacts({ card }: { card: ServerCard }) {
  return <>
    <dl className="extension-facts">
      <dt>{card.transport === 'http' ? 'Адрес' : 'Команда'}</dt><dd><code>{card.target}</code></dd>
      {card.folder && <><dt>Папка запуска</dt><dd><code>{card.folder}</code></dd></>}
      {!!card.variables.length && <><dt>Переменные</dt><dd>{card.variables.join(', ')}</dd></>}
      <dt>Файл</dt><dd><code>{card.path}</code></dd>
    </dl>
    {!!card.tools.length && <Rows title="Инструменты">{card.tools.map(tool =>
      <Row key={tool.name} label={tool.title ?? tool.wire} hint={tool.description || undefined}><span>{tool.unusable ? 'Недоступен агенту' : access[tool.access]}</span></Row>)}</Rows>}
    {!!card.removed.length && <p className="extension-quiet">Сервер больше не предлагает: {card.removed.join(', ')}.</p>}
  </>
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
    <Row label={draft.transport === 'http' ? 'Адрес' : 'Команда'} hint={<code>{draft.target}</code>} />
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

function ServersList({ api, generation }: { api: Api; generation: number }) {
  const servers = useServers(api, generation)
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
  return <section aria-label="Внешние MCP-серверы">
    {directory.errors.map((issue, index) => <Notice key={issue.path + index} kind="error"><code>{issue.path}</code>, строка {issue.line}. {issue.message}</Notice>)}
    {!items.length ? <Empty action={plus}>Серверов пока нет.</Empty> :
      <ListDetail label="Серверы" items={items} selected={card?.path} onSelect={choose} actions={plus}>
        {card && <article key={card.path} className="extension-block" aria-label={'Сервер ' + card.title}>
          <header><h3>{card.title}</h3><span>{statuses[card.status]}</span></header>
          {card.origin.kind !== 'user' && <p className="extension-quiet">{origins[card.origin.kind]}{'key' in card.origin && ' ' + card.origin.key}</p>}
          <ServerNotice card={card} refusal={refusal?.path === card.path ? refusal : undefined} />
          <ServerActions api={api} generation={generation} card={card} servers={servers} removed={() => choose('')} />
          <ServerFacts card={card} />
          <DetailBlock title="Права"><ServerRights card={card} /></DetailBlock>
          <DetailBlock title="Кто пользуется">
            <UsageList users={usersOf(value => value.servers.find(server => server.name === card.name)?.users)} />
          </DetailBlock>
        </article>}
      </ListDetail>}
    {adding && <AddServer api={api} generation={generation} servers={servers} close={() => add(false)} added={choose} />}
  </section>
}

export function McpServers() {
  const generation = useOwnerGeneration()
  const api = window.flow
  return api && generation !== undefined ? <ServersList key={generation} api={api} generation={generation} /> : null
}
