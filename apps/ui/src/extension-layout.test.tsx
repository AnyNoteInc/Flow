import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { extensionUsage, type AccessSettings, type ExtensionUsage, type FlowApi, type ServiceConnection } from '@flow/shared'
import { DetailBlock, ExtensionLayout, UsageList, chosenId, observeUsage, pickItem, withChosen } from './extension-layout'
import { AgentsTab, RoleRights } from './agents-tab'
import { CheckLine, ConnectionRights } from './company-connections'
import { ServerRights } from './mcp-servers'
import { skillRights } from './skills-tab'

const usage: ExtensionUsage = extensionUsage.parse({
  roles: [{ role: 'reviewer', users: [
    { kind: 'workflow', id: 'triage', name: 'Разбор ошибок', state: 'published' },
    { kind: 'workflow', id: 'draft-flow', name: 'Черновик разбора', state: 'draft' },
    { kind: 'repository', id: 'billing-api' },
  ] }],
  skills: [{ name: 'checklist', users: [{ kind: 'profile', name: 'reviewer' }] }],
  servers: [{ name: 'docs', users: [{ kind: 'chat', route: 'personal' }, { kind: 'chat', route: 'mcp' }] }],
  connections: [{ name: 'mail', users: [{ kind: 'comms', channel: 'mail' }] }],
})

it('keeps the chosen item in the hash next to the other parameters', () => {
  expect(chosenId('#/extensions/mcp')).toBeUndefined()
  expect(chosenId('#/extensions/mcp?id=docs')).toBe('docs')
  expect(withChosen('#/extensions?group=agents', 'profile/reviewer')).toBe('#/extensions?group=agents&id=profile%2Freviewer')
  expect(chosenId(withChosen('#/extensions?id=old', 'skill/checklist'))).toBe('skill/checklist')
  expect(withChosen('', 'docs')).toBe('#/?id=docs')
  const items = [{ id: 'a' }, { id: 'b' }]
  expect(pickItem(items, 'b')).toBe(items[1])
  // A link to an item that is gone opens the first one rather than an empty pane.
  expect(pickItem(items, 'gone')).toBe(items[0])
  expect(pickItem([], 'a')).toBeUndefined()
})

it('lays out a keyboard list and the details region with the chosen item selected', () => {
  const html = renderToStaticMarkup(<ExtensionLayout label="Серверы" selected="docs" choose={vi.fn()} items={[
    { id: 'docs', name: 'docs', state: 'Подтверждён', detail: 'Ваш файл', users: usage.roles[0]!.users },
    { id: 'tracker', name: 'tracker', users: [] },
  ]}><DetailBlock title="Права"><p>Только чтение</p></DetailBlock></ExtensionLayout>)
  expect(html).toContain('<nav class="extension-list" aria-label="Серверы">')
  expect(html).toContain('role="listbox" aria-label="Серверы"')
  expect(html.match(/role="option"/g)).toHaveLength(2)
  expect(html).toMatch(/role="option" aria-selected="true" data-item="docs" tabindex="0"/)
  expect(html).toMatch(/role="option" aria-selected="false" data-item="tracker" tabindex="-1"/)
  expect(html).toContain('Ваш файл · 2 процесса')
  expect(html).toContain('Без процессов')
  expect(html).toContain('<section class="extension-detail" aria-label="Сведения">')
  expect(html).toContain('<section class="extension-block" aria-label="Права"><h4>Права</h4>')
})

it('links every user to its place and shows no addresses', () => {
  const all = [...usage.roles[0]!.users, ...usage.skills[0]!.users, ...usage.servers[0]!.users, ...usage.connections[0]!.users]
  const html = renderToStaticMarkup(<UsageList users={all} />)
  expect(html).toContain('href="#/processes?workflow=triage">Разбор ошибок</a><span class="flow-chip ">Опубликован')
  expect(html).toContain('href="#/processes?workflow=draft-flow">Черновик разбора</a><span class="flow-chip ">Черновик')
  expect(html).toContain('href="#/repos">billing-api')
  expect(html).toContain('href="#/extensions?id=profile%2Freviewer">reviewer')
  expect(html).toContain('>Личные чаты<')
  expect(html).toContain('>Чат с MCP<')
  expect(html).toContain('href="#/inbox/messages">Почта')
  expect(html).not.toContain('://')
  expect(html.match(/href="(?!#\/)/g)).toBeNull()
  expect(renderToStaticMarkup(<UsageList users={[]} none="Никто" />)).toContain('>Никто<')
  expect(renderToStaticMarkup(<UsageList users="loading" />)).toContain('Узнаём, кто пользуется')
  expect(renderToStaticMarkup(<UsageList users="error" />)).toContain('role="alert"')
  expect(renderToStaticMarkup(<UsageList users="signedOut" />)).toContain('Войдите в Codex')
})

it('rereads the usage on the changes it follows and publishes only the latest answer', async () => {
  const listeners = new Map<string, () => void>()
  const stop = vi.fn()
  let first!: (value: ExtensionUsage) => void
  const read = vi.fn().mockReturnValueOnce(new Promise<ExtensionUsage>(resolve => { first = resolve }))
    .mockResolvedValueOnce(usage).mockRejectedValue(new Error('Internal details'))
  const publish = vi.fn()
  const close = observeUsage({ on: ((event: string, receive: () => void) => { listeners.set(event, receive); return stop }) as unknown as FlowApi['on'],
    extensions: { usage: read } }, 4, publish)
  expect([...listeners.keys()]).toEqual(['workflows.changed', 'config.changed', 'mcp.changed', 'comms.changed', 'settings.accessChanged'])
  listeners.get('workflows.changed')!()
  first({ roles: [], skills: [], servers: [], connections: [] })
  await Promise.resolve(); await Promise.resolve()
  expect(publish.mock.calls).toEqual([[usage]])
  listeners.get('mcp.changed')!()
  await Promise.resolve(); await Promise.resolve()
  expect(publish.mock.calls.at(-1)).toEqual(['error'])
  close()
  expect(stop).toHaveBeenCalledTimes(5)
  expect(read.mock.calls.every(([session]) => session.generation === 4)).toBe(true)
})

it('shows the roles in every build, with their rights read only and a link to change them', () => {
  vi.stubGlobal('window', { flow: undefined })
  const api = { settings: { access: vi.fn() }, on: vi.fn() } as unknown as FlowApi
  const html = renderToStaticMarkup(<AgentsTab account={{ available: true, method: 'chatgpt', mode: 'live' }} api={api} />)
  vi.unstubAllGlobals()
  expect(html.match(/role="option"/g)).toHaveLength(3)
  expect(html).toMatch(/aria-selected="true" data-item="role:analyst"/)
  for (const block of ['Состояние', 'Права', 'Кто пользуется']) expect(html).toContain(`aria-label="${block}"`)
  // The live build has no profile files to edit.
  expect(html).not.toMatch(/Новый профиль|Редактировать файл|Сохранить файл/)
  const access = { epoch: 1, application: false, repo: false, connections: [], tools: [
    { role: 'reviewer', name: 'flow_repo_read', selected: 'ask', effective: 'ask', choices: ['ask', 'deny'], description: 'Чтение кода' },
    { role: 'chat', name: 'flow_watch_list', selected: 'allow', effective: 'allow', choices: ['allow'], description: 'Наблюдения' },
  ] } as unknown as AccessSettings
  const rights = renderToStaticMarkup(<RoleRights role="reviewer" access={access} />)
  expect(rights).toContain('Чтение кода')
  expect(rights).toContain('>Спросить<')
  expect(rights).not.toContain('Наблюдения')
  expect(rights).toContain('>Запрещено<')
  expect(rights).toContain('href="#/settings?group=permissions"')
  expect(rights).not.toMatch(/<select|<button|<input/)
})

it('says when a connection was checked, and «Не проверялось» before the first check', () => {
  expect(renderToStaticMarkup(<CheckLine kind="gitlab" state={undefined} />)).toContain('Не проверялось')
  expect(renderToStaticMarkup(<CheckLine kind="gitlab" state="pending" />)).toContain('Проверяем подключение')
  const done = renderToStaticMarkup(<CheckLine kind="sentry" state={{ name: 'sentry', result: 'unreachable', checkedAt: '2026-12-25T10:00:00Z' }} />)
  expect(done).toMatch(/^<p role="status" data-result="unreachable">Проверено .+ · <span>Сервер недоступен<\/span><\/p>$/)
  expect(renderToStaticMarkup(<CheckLine kind="sentry" state={{ name: 'sentry', result: 'ok', checkedAt: '2026-12-25T10:00:00Z' }} />)).toContain('<span>Подключено</span>')
  expect(renderToStaticMarkup(<CheckLine kind="telegram" state={undefined} />)).toContain('Вход и чаты')
})

it('shows what a connection may read without its secrets', () => {
  const gitlab = { kind: 'gitlab', name: 'gitlab-main', origin: 'https://gitlab.company.invalid/', projects: ['pay/api'], token: '${secret:company.gitlab-main.token}' } as ServiceConnection
  const access = { epoch: 1, application: true, repo: false, tools: [], connections: [
    { source: 'gitlab', enabled: true, minutes: 2, useReference: false, permitted: true, online: true, effectiveMinutes: 3 },
  ] } as unknown as AccessSettings
  const html = renderToStaticMarkup(<ConnectionRights connection={gitlab} access={access} />)
  expect(html).toContain('pay/api')
  expect(html).toContain('Каждые 3 мин.')
  expect(html).toContain('Только после решения во «Входящих»')
  expect(html).not.toMatch(/secret|:\/\//)
  const grafana = { kind: 'grafana', name: 'grafana', origin: 'https://grafana.company.invalid/', token: '${secret:company.grafana.token}', datasources: ['prom'],
    limits: { timeoutSeconds: 20, maxResults: 200, maxRangeHours: 24, maxBytes: 1048576 } } as ServiceConnection
  expect(renderToStaticMarkup(<ConnectionRights connection={grafana} />)).toContain('Только чтение')
})

it('names the rights of servers and skills from their files', () => {
  const html = renderToStaticMarkup(<ServerRights server={{ origin: { kind: 'user' }, name: 'docs', transport: 'stdio', target: 'flow-search', args: [],
    environment: [], scripts: [], requested: ['search'], disabled: ['delete'], ask: ['add_comment'], roles: ['reviewer', 'chat'], projects: [], workflows: ['triage'] }} />)
  expect(html).toContain('Ревьюер, Чат')
  expect(html).toContain('>search<')
  expect(html).toContain('>add_comment<')
  expect(html).toContain('>delete<')
  expect(html).toContain('Без ограничения')
  expect(html).toContain('>triage<')
  expect(skillRights({ scripted: false, status: 'plain' })).toBe('Без скриптов')
  expect(skillRights({ scripted: true, status: 'pending' })).toBe('Скрипты · нужно подтверждение')
  expect(skillRights({ scripted: true, status: 'approved' })).toBe('Скрипты · версия подтверждена')
})
