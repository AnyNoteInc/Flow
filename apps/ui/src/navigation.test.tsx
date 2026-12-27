import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { AuthStatus } from '@flow/shared'
import { SectionTabs, Sidebar } from './navigation'
import { findRoutes, groups, inbox, resolveRoute, routes, sectionTabs } from './routes'

it('keeps every hash route inside the current document', () => {
  vi.stubGlobal('window', {})
  for (const route of routes) {
    expect(resolveRoute(`#/${route.id}`)).toBe(route)
    const html = renderToStaticMarkup(<Sidebar route={route} />)
    expect(html.match(/aria-current="page"/g)).toHaveLength(1)
    const current = route.parent ?? route
    expect(html).toContain(`href="#/${current.id}" aria-current="page"`)
    expect(html).not.toMatch(/<a [^>]*href="(?!#\/)/)
  }
})

it('mentions Codex in the menu only while it needs the person', () => {
  vi.stubGlobal('window', {})
  // The quick jump lists the tab «Codex» at any time; the menu itself does not.
  const menu = (account?: Partial<AuthStatus>) => renderToStaticMarkup(
    <Sidebar route={inbox} account={account && { available: false, method: null, ...account }} />).replace(/<dialog.*<\/dialog>/, '')
  for (const account of [undefined, { available: true, online: true }, { available: true, online: true, mode: 'replay' as const }])
    expect(menu(account)).not.toMatch(/Codex|Завершите/)
  expect(menu({ online: true })).toMatch(/href="#\/extensions\/connections"[^>]* aria-label="Войти в Codex"/)
  expect(menu({ online: true, pending: true })).toContain('>Завершите вход<')
  expect(menu({ online: false })).toContain('>Codex не отвечает<')
})

it('marks the open tab of a section and shows no tabs elsewhere', () => {
  const html = renderToStaticMarkup(<SectionTabs route={resolveRoute('#/processes/runs')} />)
  expect(html).toContain('<nav class="flow-tabs " aria-label="Раздел «Процессы»">')
  expect(html).toContain('href="#/processes/runs" aria-current="page">Прогоны</a>')
  expect(html.match(/aria-current/g)).toHaveLength(1)
  expect(renderToStaticMarkup(<SectionTabs route={inbox} />)).toBe('')
})

it('opens the inbox on startup or an unknown hash', () => {
  expect(resolveRoute('')).toBe(inbox)
  expect(resolveRoute('#/unknown')).toBe(inbox)
})

it('opens links to the sections of the earlier menu, with their parameters', () => {
  const targets = { chat: 'overview', browser: 'overview', schedule: 'processes/schedule', agents: 'extensions', connections: 'extensions/connections' }
  for (const [from, to] of Object.entries(targets)) expect(resolveRoute(`#/${from}?item=1`).id).toBe(to)
  expect(resolveRoute('#/toString')).toBe(inbox)
})

it('leads the addresses of removed settings sections to their new places', () => {
  const targets = { connectors: 'extensions/connections', connections: 'extensions/connections', repos: 'repos', packages: 'settings', deployment: 'settings', agents: 'extensions', mcp: 'extensions/mcp', workflows: 'processes',
    permissions: 'settings', toString: 'settings' }
  for (const [group, to] of Object.entries(targets)) expect(resolveRoute('#/settings?group=' + group).id).toBe(to)
  expect(resolveRoute('#/settings').id).toBe('settings')
})

it('starts the menu with the inbox and the chat', () => {
  expect(groups[0]!.slice(0, 2).map(route => route.label)).toEqual(['Входящие', 'Чат'])
})

it('finds a section by its former name after the sections named so', () => {
  expect(findRoutes('обзор').map(route => route.id)).toEqual(['overview'])
  expect(findRoutes('чат').map(route => route.id)).toEqual(['overview'])
  expect(findRoutes('подключения').map(route => route.id)).toEqual(['extensions/connections'])
  expect(findRoutes('агент').map(route => route.id)).toEqual(['extensions'])
  expect(findRoutes('РАСПИС').map(route => route.id)).toEqual(['processes/schedule'])
})

it('puts the four tabs of «Расширения» under the section, skills last', () => {
  const extensions = routes.find(route => route.id === 'extensions')!
  expect(sectionTabs.get(extensions)!.map(tab => [tab.route.id, tab.label])).toEqual([
    ['extensions', 'Агенты'], ['extensions/connections', 'Codex'], ['extensions/mcp', 'MCP-серверы'], ['extensions/skills', 'Скиллы']])
  expect(resolveRoute('#/extensions/skills?id=skill%2Fchecklist').parent).toBe(extensions)
  expect(findRoutes('скилл').map(route => route.id)).toEqual(['extensions/skills', 'extensions'])
})
