import { useEffect, useState, type ReactNode } from 'react'
import { Button, Chip, Field, Option, Select } from '@flow/design-system'
import { TelegramSessionPanel } from './telegram-session'
import { DetailBlock, ExtensionLayout, UsageList, pickItem, plural, useAccess, useChosen, useExtensionUsage, type ExtensionItem } from './extension-layout'
import { useOwnerGeneration } from './owner'
import {
  companyConnectionSave, connectionSecretRef, connectionSecretRefs, defaultObservabilityLimits, defaultPollLimits,
  type CompanyConnectionProblem, type CompanyConnectionView, type ConnectionSecretSlot, type ServiceCheck, type ServiceConnection, type ServiceKind,
} from '@flow/shared'

const kinds: Record<ServiceKind, string> = {
  sentry: 'Sentry', gitlab: 'GitLab', jira: 'Jira', exchange: 'Exchange',
  grafana: 'Grafana', elasticsearch: 'Elasticsearch', jaeger: 'Jaeger', telegram: 'Telegram',
}
const schemes: Partial<Record<ServiceKind, [string, string][]>> = {
  jira: [['bearer', 'Персональный токен'], ['basic', 'Пользователь и пароль']],
  exchange: [['ntlm', 'NTLM'], ['basic', 'Basic через TLS'], ['negotiate', 'Kerberos (Negotiate)']],
  elasticsearch: [['apiKey', 'Ключ API'], ['basic', 'Пользователь и пароль']],
  jaeger: [['none', 'Без токена'], ['token', 'Токен']],
}
const lists: Partial<Record<ServiceKind, string>> = {
  sentry: 'Проекты', gitlab: 'Проекты (группа/проект)', jira: 'Ключи проектов', grafana: 'Источники данных (uid)',
  elasticsearch: 'Индексы (префикс и *)', jaeger: 'Сервисы (пусто — все)',
}
const secretTitles: Record<ConnectionSecretSlot, string> = { token: 'Токен', password: 'Пароль', key: 'Ключ API', apiHash: 'api_hash' }
const problems: Record<CompanyConnectionProblem, string> = {
  stale: 'Подключение изменили, пока открыт редактор. Откройте его заново.',
  secretRequired: 'Введите секрет. Новое подключение, новый адрес или новый сертификат требуют его заново.',
  nameTaken: 'Это имя уже занято другим подключением.',
  kindTaken: 'Подключение этой системы уже есть. Sentry, GitLab, Jira, Exchange и Telegram подключаются по одному разу.',
  limit: 'Можно сохранить не больше 64 подключений.',
  keychain: 'Хранилище ключей macOS недоступно. Подключение не сохранено.',
  secretLost: 'Адрес сохранён, но хранилище ключей macOS не приняло секрет. Откройте подключение заново и введите секрет.',
}

const checkTitles: Record<ServiceCheck['result'], string> = {
  ok: 'Подключено', address: 'По адресу отвечает не эта система', certificate: 'Сертификат сервера не принят',
  credentials: 'Токен или пароль не приняты', permissions: 'Недостаточно прав', unreachable: 'Сервер недоступен',
  incompatible: 'Неподдерживаемая версия или ответ',
}
// What a named data source, index or service lacks (S6-17.6).
const missing: Partial<Record<ServiceKind, string>> = {
  grafana: 'Нет доступа к источнику', elasticsearch: 'Нет доступа к индексу или он пуст', jaeger: 'Jaeger не знает сервис',
}
export const checkText = (kind: ServiceKind, { result, subject }: ServiceCheck) =>
  kind === 'grafana' && result === 'incompatible' && subject ? 'Источник не Prometheus' :
    (result === 'permissions' && subject && missing[kind]) || checkTitles[result]
// Checked through the processes that use them (S6-17.2, S6-17.5, S6-17.6). Telegram has its own panel.
const checkable = new Set<ServiceKind>(['sentry', 'gitlab', 'jira', 'exchange', 'grafana', 'elasticsearch', 'jaeger'])

type Draft = {
  expected: number | null; original?: ServiceConnection; kind: ServiceKind; name: string; address: string; ca: string
  items: string; organization: string; mailbox: string; scheme: string; user: string; apiId: string; secret: string
}

function slotOf(kind: ServiceKind, scheme: string): ConnectionSecretSlot | undefined {
  if (kind === 'telegram') return 'apiHash'
  if (kind === 'exchange') return scheme === 'negotiate' ? undefined : 'password'
  if (kind === 'jaeger') return scheme === 'token' ? 'token' : undefined
  if (kind === 'jira' || kind === 'elasticsearch') return scheme === 'basic' ? 'password' : scheme === 'apiKey' ? 'key' : 'token'
  return 'token'
}
function empty(kind: ServiceKind): Draft {
  return { expected: null, kind, name: '', address: '', ca: '', items: '', organization: '', mailbox: '', user: '', apiId: '', secret: '',
    scheme: schemes[kind]?.[0]?.[0] ?? '' }
}
function draftOf({ connection: c, revision }: CompanyConnectionView): Draft {
  const auth = 'auth' in c ? c.auth : undefined
  return { ...empty(c.kind), expected: revision, original: c, name: c.name,
    address: c.kind === 'exchange' ? c.ews : c.kind === 'telegram' ? '' : c.origin,
    ca: 'ca' in c ? c.ca ?? '' : '',
    items: (c.kind === 'grafana' ? c.datasources : c.kind === 'elasticsearch' ? c.indices : c.kind === 'jaeger' ? c.services :
      'projects' in c ? c.projects : []).join('\n'),
    organization: c.kind === 'sentry' ? c.organization : '', mailbox: c.kind === 'exchange' ? c.mailbox : '',
    scheme: auth ? auth.scheme : c.kind === 'jaeger' ? (c.token ? 'token' : 'none') : '',
    user: auth && 'user' in auth ? auth.user : '', apiId: c.kind === 'telegram' ? String(c.apiId) : '' }
}
function build(d: Draft) {
  const name = d.name.trim()
  const slot = slotOf(d.kind, d.scheme)
  const ref = slot && connectionSecretRef(name, slot)
  const items = d.items.split(/[\s,]+/).filter(Boolean)
  const ca = d.ca.trim() ? { ca: d.ca.trim() + '\n' } : {}
  const common = { name, origin: d.address.trim(), ...ca }
  const kept = d.original?.kind === d.kind ? d.original : undefined
  const limits = kept && 'limits' in kept ? kept.limits : defaultObservabilityLimits
  const polling = kept && 'polling' in kept && kept.polling ? { polling: kept.polling } : {}
  const auth = (secret: string) => d.scheme === 'basic' ? { scheme: 'basic', user: d.user.trim(), password: ref } : { scheme: d.scheme, [secret]: ref }
  const connection = {
    sentry: () => ({ kind: 'sentry', ...common, organization: d.organization.trim(), projects: items, token: ref, ...polling }),
    gitlab: () => ({ kind: 'gitlab', ...common, projects: items, token: ref, ...polling }),
    jira: () => ({ kind: 'jira', ...common, projects: items, auth: auth('token'), ...polling }),
    exchange: () => ({ kind: 'exchange', name, ews: d.address.trim(), mailbox: d.mailbox.trim(),
      auth: d.scheme === 'negotiate' ? { scheme: 'negotiate' } : { scheme: d.scheme, user: d.user.trim(), password: ref } }),
    grafana: () => ({ kind: 'grafana', ...common, token: ref, datasources: items, limits }),
    elasticsearch: () => ({ kind: 'elasticsearch', ...common, indices: items, limits, auth: auth('key') }),
    jaeger: () => ({ kind: 'jaeger', ...common, services: items, limits, ...ref && { token: ref } }),
    telegram: () => ({ kind: 'telegram', name, apiId: Number(d.apiId), apiHash: ref,
      chats: kept?.kind === 'telegram' ? kept.chats : [], ...kept?.kind === 'telegram' && kept.titles && { titles: kept.titles } }),
  }[d.kind]()
  return companyConnectionSave.safeParse({ connection, expected: d.expected, secrets: slot && d.secret ? { [slot]: d.secret } : {} })
}
function address(c: ServiceConnection) {
  return c.kind === 'exchange' ? c.ews + ' · ' + c.mailbox : c.kind === 'telegram' ? 'api_id ' + c.apiId : c.origin
}

const when = (at: string) => new Date(at).toLocaleString('ru-RU', { dateStyle: 'medium', timeStyle: 'short' })
type Check = ServiceCheck | 'pending' | undefined
/** The last check: «Проверено … · Подключено», or «Не проверялось» since the start of the app (decision S7-12). */
export function CheckLine({ kind, state }: { kind: ServiceKind; state: Check }) {
  if (state === 'pending') return <p role="status">Проверяем подключение…</p>
  if (!checkable.has(kind)) return <p className="extension-quiet">Проверяется при входе: «Вход и чаты».</p>
  if (!state) return <p className="extension-quiet" data-result="none">Не проверялось</p>
  return <p role="status" data-result={state.result}>Проверено {when(state.checkedAt)} · <span>{checkText(kind, state)}</span>
    {state.subject ? ' · ' + state.subject : ''}</p>
}

const observability = new Set<ServiceKind>(['grafana', 'elasticsearch', 'jaeger'])
type Access = ReturnType<typeof useAccess>
/** What the connection lets Flow read and how often, from its saved settings and «Права и безопасность». */
export function ConnectionRights({ connection: c, access }: { connection: ServiceConnection; access?: Access }) {
  const rows: [string, string][] = []
  if (c.kind === 'sentry') rows.push(['Организация', c.organization])
  if (c.kind === 'sentry' || c.kind === 'gitlab' || c.kind === 'jira') rows.push([lists[c.kind]!, c.projects.join(', ')])
  if (c.kind === 'grafana') rows.push([lists.grafana!, c.datasources.join(', ')])
  if (c.kind === 'elasticsearch') rows.push([lists.elasticsearch!, c.indices.join(', ')])
  if (c.kind === 'jaeger') rows.push(['Сервисы', c.services.join(', ') || 'Все сервисы'])
  if (c.kind === 'exchange') rows.push(['Почтовый ящик', c.mailbox])
  if (c.kind === 'telegram') rows.push(['Чаты', c.chats.length ? plural(c.chats.length, 'чат', 'чата', 'чатов') : 'Не выбраны'])
  const auth = 'auth' in c ? schemes[c.kind]?.find(([id]) => id === c.auth.scheme)?.[1] :
    c.kind === 'jaeger' ? c.token ? 'Токен' : 'Без токена' : c.kind === 'telegram' ? 'api_hash' : 'Токен'
  if (auth) rows.push(['Вход', auth])
  if ('limits' in c) rows.push(['Лимиты чтения', c.limits.timeoutSeconds + ' с · до ' + c.limits.maxResults + ' строк · за ' + c.limits.maxRangeHours + ' ч'])
  if (c.kind === 'sentry' || c.kind === 'gitlab' || c.kind === 'jira') {
    const poll = c.polling ?? defaultPollLimits
    const source = access && access !== 'error' ? access.connections.find(item => item.source === c.kind) : undefined
    rows.push(['Опрос', (source ? !source.permitted ? 'Закрыт в «Права и безопасность» · ' : !source.enabled ? 'Выключен · ' :
      'Каждые ' + source.effectiveMinutes + ' мин. · ' : '') + 'до ' + poll.maxPages + ' стр. по ' + poll.pageSize])
  }
  rows.push(['Изменения', observability.has(c.kind) ? 'Только чтение' : 'Только после решения во «Входящих»'])
  return <dl className="extension-facts">{rows.map(([title, value]) => <ConnectionFact key={title} title={title}>{value}</ConnectionFact>)}</dl>
}
function ConnectionFact({ title, children }: { title: string; children: ReactNode }) {
  return <><dt>{title}</dt><dd>{children}</dd></>
}

/** «Расширения → Подключения»: the list of connections and the details of the chosen one. */
function ConnectionsLayout({ items, chosen, choose, checks, article }: {
  items: CompanyConnectionView[]; chosen?: string; choose: (id: string) => void
  checks: Record<string, ServiceCheck | 'pending'>; article: (view: CompanyConnectionView, last: { check: Check }) => ReactNode
}) {
  const generation = useOwnerGeneration()
  const { usage, usersOf } = useExtensionUsage(generation, items)
  const access = useAccess(window.flow!)
  // A check made on this screen is newer than the one the core reported when it was opened.
  const checkOf = (name: string): Check => checks[name] ?? usage?.connections.find(item => item.name === name)?.lastCheck
  const rows: ExtensionItem[] = items.map(({ connection }) => {
    const check = checkOf(connection.name)
    return { id: connection.name, name: connection.name, state: kinds[connection.kind],
      detail: !checkable.has(connection.kind) ? 'Вход и чаты' : check === 'pending' ? 'Проверяем…' : check ? checkText(connection.kind, check) : 'Не проверялось',
      users: usage?.connections.find(item => item.name === connection.name)?.users }
  })
  const view = items.find(item => item.connection.name === pickItem(rows, chosen)?.id)
  return <ExtensionLayout label="Подключения" items={rows} selected={view?.connection.name} choose={choose}>
    {view ? <>
      <DetailBlock title="Состояние">{article(view, { check: checkOf(view.connection.name) })}</DetailBlock>
      <DetailBlock title="Права"><ConnectionRights connection={view.connection} access={access} /></DetailBlock>
      <DetailBlock title="Кто пользуется">
        <UsageList users={usersOf(value => value.connections.find(item => item.name === view.connection.name)?.users)}
          none="Подключение не названо ни в одном процессе и канале «Связи»." />
      </DetailBlock>
    </> : <p className="extension-quiet">Выберите подключение.</p>}
  </ExtensionLayout>
}

// S6-17.1: company systems for the pilot. Secrets are entered here once and kept in the OS keychain.
// `layout`: the tab of «Расширения» (S7-12), the list on the left and the chosen connection on the right.
export function CompanyConnections({ layout = false }: { layout?: boolean }) {
  const [chosen, choose] = useChosen()
  const [items, setItems] = useState<CompanyConnectionView[]>()
  const [draft, edit] = useState<Draft>()
  const [session, openSession] = useState<string>()
  const [removing, setRemoving] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [tick, refresh] = useState(0)
  const [checks, setChecks] = useState<Record<string, ServiceCheck | 'pending'>>({})
  useEffect(() => {
    let active = true
    void window.flow?.company.connections.list().then(next => { if (active) setItems(next) }, () => { if (active) setItems([]) })
    return () => { active = false }
  }, [tick])
  const api = window.flow
  if (!api) return null
  function patch(part: Partial<Draft>) { if (draft) edit({ ...draft, ...part }) }
  async function save() {
    if (!draft || busy) return
    const input = build(draft)
    if (!input.success) {
      setMessage('Проверьте поля: ' + [...new Set(input.error.issues.map(issue => String(issue.path.at(-1) ?? issue.path[0] ?? '')))].join(', ') + '.')
      return
    }
    setBusy(true); setMessage('')
    try {
      const result = await api!.company.connections.save(input.data)
      if (result.ok) {
        edit(undefined)
        setChecks(value => { const next = { ...value }; delete next[result.item.connection.name]; return next })
        setMessage('Подключение «' + result.item.connection.name + '» сохранено.')
        if (layout) choose(result.item.connection.name)
      }
      else setMessage(problems[result.problem])
    } catch { setMessage('Не удалось сохранить подключение.') }
    finally { setBusy(false); refresh(value => value + 1) }
  }
  async function check(name: string) {
    setChecks(value => ({ ...value, [name]: 'pending' }))
    try {
      const result = await api!.company.connections.check(name)
      setChecks(value => ({ ...value, [name]: result }))
    } catch {
      setChecks(value => { const next = { ...value }; delete next[name]; return next })
      setMessage('Не удалось проверить подключение.')
    }
  }
  async function remove(view: CompanyConnectionView) {
    setBusy(true); setMessage('')
    try {
      const result = await api!.company.connections.remove({ name: view.connection.name, expected: view.revision })
      setMessage(result.ok ? result.session ?
        'Подключение удалено, но Telegram не подтвердил выход. Завершите сессию «Поток» в Telegram: «Настройки» → «Устройства».' :
        'Подключение удалено вместе с секретами.' : result.problem === 'stale' ? problems.stale :
        'Подключение удалено, но хранилище ключей не удалило его секрет. Удалите запись «company.' + view.connection.name + '» в «Связке ключей».')
    } catch { setMessage('Не удалось удалить подключение.') }
    finally { setRemoving(undefined); setBusy(false); refresh(value => value + 1) }
  }
  // One connection: its address, the last check and the actions. `last` is given in the layout, where the core's
  // last check counts too; the settings show only checks made while they are open. It is boxed because an
  // unchecked connection has no check, and a bare `undefined` would read as «not in the layout».
  function article(view: CompanyConnectionView, last?: { check: Check }) {
    const state = last ? last.check : checks[view.connection.name]
    return <article key={view.connection.name} className="preference-note" aria-label={view.connection.name}>
      <div className="preference-actions"><h4>{view.connection.name}</h4><Chip>{kinds[view.connection.kind]}</Chip></div>
      <p>{address(view.connection)}</p>
      {last ? <CheckLine kind={view.connection.kind} state={state} /> : state && (state === 'pending' ?
        <p role="status">Проверяем подключение…</p> :
        <p role="status" data-result={state.result}>{checkText(view.connection.kind, state)}{state.subject ? ' · ' + state.subject : ''}</p>)}
      {view.connection.kind === 'telegram' && session === view.connection.name ? <TelegramSessionPanel
        view={{ ...view, connection: view.connection }} close={() => openSession(undefined)}
        saved={text => { openSession(undefined); setMessage(text); refresh(value => value + 1) }} /> :
      removing === view.connection.name ? <div className="preference-actions">
        <span>{view.connection.kind === 'telegram' ? 'Выйти из Telegram и удалить подключение с секретами?' : 'Удалить подключение и его секрет?'}</span>
        <Button variant="primary" disabled={busy} onClick={() => void remove(view)}>Удалить</Button>
        <Button disabled={busy} onClick={() => setRemoving(undefined)}>Отмена</Button>
      </div> : <div className="preference-actions">
        {view.connection.kind === 'telegram' && <Button variant="tonal" disabled={busy}
          onClick={() => { setMessage(''); openSession(view.connection.name) }}>Вход и чаты</Button>}
        {checkable.has(view.connection.kind) && <Button variant="tonal" disabled={busy || checks[view.connection.name] === 'pending'}
          onClick={() => void check(view.connection.name)}>Проверить подключение</Button>}
        <Button variant="tonal" disabled={busy} onClick={() => { setMessage(''); edit(draftOf(view)) }}>Изменить</Button>
        <Button disabled={busy} onClick={() => setRemoving(view.connection.name)}>Удалить</Button>
      </div>}
    </article>
  }
  const slot = draft && slotOf(draft.kind, draft.scheme)
  // The keychain keeps the secret only while it goes to the same address and CA.
  const before = draft?.original && draftOf({ connection: draft.original, revision: 1, updatedAt: '' })
  const stored = !!(draft?.original && before && slot && slot in connectionSecretRefs(draft.original) &&
    before.address.trim() === draft.address.trim() && before.ca.trim() === draft.ca.trim())
  return <section className="repository-list" aria-label="Подключения компании">
    <h3>Подключения компании</h3>
    <p>Адреса систем компании и учётные данные для пилота. Токены и пароли хранятся в хранилище ключей macOS и после сохранения
      не показываются. Сохранение не обращается к системам компании.</p>
    {message && <p role="status">{message}</p>}
    {draft ? <div className="preference-note">
      <h4>{draft.expected ? 'Изменить подключение' : 'Новое подключение'}</h4>
      <fieldset className="repo-fields" disabled={busy}>
        <label>Система<Select aria-label="Система" className="flow-field" value={draft.kind} disabled={!!draft.expected}
          onChange={next => edit({ ...empty(next as ServiceKind), name: draft.name, address: draft.address, ca: draft.ca })}>
          {(Object.keys(kinds) as ServiceKind[]).map(kind => <Option key={kind} value={kind}>{kinds[kind]}</Option>)}
        </Select></label>
        <label>Имя<Field aria-label="Имя подключения" value={draft.name} maxLength={80} disabled={!!draft.expected}
          onChange={event => patch({ name: event.target.value })} /></label>
        {draft.kind !== 'telegram' && <label className="repo-wide">{draft.kind === 'exchange' ? 'Адрес EWS' : 'Адрес'}
          <Field aria-label="Адрес" value={draft.address} maxLength={256} placeholder={draft.kind === 'exchange'
            ? 'https://mail.company.ru/EWS/Exchange.asmx' : 'https://' + draft.kind + '.company.ru/'}
            onChange={event => patch({ address: event.target.value })} /></label>}
        {draft.kind === 'sentry' && <label>Организация<Field aria-label="Организация" value={draft.organization} maxLength={64}
          onChange={event => patch({ organization: event.target.value })} /></label>}
        {draft.kind === 'exchange' && <label>Почтовый ящик<Field aria-label="Почтовый ящик" type="email" value={draft.mailbox} maxLength={254}
          onChange={event => patch({ mailbox: event.target.value })} /></label>}
        {draft.kind === 'telegram' && <label>api_id<Field aria-label="api_id" inputMode="numeric" value={draft.apiId} maxLength={10}
          onChange={event => patch({ apiId: event.target.value })} /></label>}
        {lists[draft.kind] && <label className="repo-wide">{lists[draft.kind]}<textarea aria-label={lists[draft.kind]} className="flow-field"
          rows={3} value={draft.items} onChange={event => patch({ items: event.target.value })} /></label>}
        {schemes[draft.kind] && <label>Вход<Select aria-label="Способ входа" className="flow-field" value={draft.scheme}
          onChange={next => patch({ scheme: next, secret: '' })}>
          {schemes[draft.kind]!.map(([value, title]) => <Option key={value} value={value}>{title}</Option>)}
        </Select></label>}
        {(draft.scheme === 'basic' || draft.scheme === 'ntlm') && <label>Пользователь<Field aria-label="Пользователь" value={draft.user}
          maxLength={256} placeholder={draft.kind === 'exchange' ? 'DOMAIN\\user' : ''} onChange={event => patch({ user: event.target.value })} /></label>}
        {slot && <label>{secretTitles[slot]}<Field aria-label={secretTitles[slot]} type="password" autoComplete="off" value={draft.secret}
          maxLength={16384} placeholder={stored ? 'Сохранён. Оставьте пустым, чтобы не менять' : ''}
          onChange={event => patch({ secret: event.target.value })} /></label>}
        {draft.kind !== 'telegram' && draft.kind !== 'exchange' && <label className="repo-wide">Центр сертификации компании (PEM, если сертификата нет в системе)
          <textarea aria-label="Центр сертификации" className="flow-field" rows={3} value={draft.ca} onChange={event => patch({ ca: event.target.value })} /></label>}
      </fieldset>
      {draft.kind === 'exchange' && <p>Сертификат сервера проверяет macOS. Центр сертификации компании должен быть в «Связке ключей», как для Outlook.
        Почта начнёт читаться после включения канала ниже.</p>}
      {draft.kind === 'telegram' && <p>api_id и api_hash выдаёт my.telegram.org в разделе API development tools. После сохранения откройте
        «Вход и чаты»: «Поток» войдёт как ещё одно ваше устройство.</p>}
      {draft.scheme === 'negotiate' && <p>Вход по билету Kerberos этого Mac. Пароль не хранится.</p>}
      {draft.expected !== null && <p>После смены адреса или сертификата секрет нужно ввести заново.</p>}
      <div className="preference-actions">
        <Button variant="primary" disabled={busy} onClick={() => void save()}>Сохранить подключение</Button>
        <Button disabled={busy} onClick={() => { edit(undefined); setMessage('') }}>Отмена</Button>
      </div>
    </div> : <>
      {items === undefined ? <p>Загружаем подключения…</p> : !items.length && <p>Подключений пока нет.</p>}
      {layout && items?.length ? <ConnectionsLayout items={items} chosen={chosen} choose={choose} checks={checks} article={article} /> :
        items?.map(view => article(view))}
      <div><Button variant="primary" disabled={busy || items === undefined || items.length >= 64}
        onClick={() => { setMessage(''); edit(empty('gitlab')) }}>Добавить подключение</Button></div>
    </>}
  </section>
}
