import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { Sidebar } from './navigation'
import { findRoutes, inbox, resolveRoute, routes } from './routes'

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

it('opens the inbox on startup or an unknown hash', () => {
  expect(resolveRoute('')).toBe(inbox)
  expect(resolveRoute('#/unknown')).toBe(inbox)
})

it('opens links to the sections of the earlier menu, with their parameters', () => {
  const targets = { chat: 'overview', browser: 'overview', schedule: 'processes/schedule', agents: 'extensions', connections: 'extensions/connections' }
  for (const [from, to] of Object.entries(targets)) expect(resolveRoute(`#/${from}?item=1`).id).toBe(to)
  expect(resolveRoute('#/toString')).toBe(inbox)
})

it('finds a section by its former name after the sections named so', () => {
  expect(findRoutes('чат').map(route => route.id)).toEqual(['overview'])
  expect(findRoutes('агент').map(route => route.id)).toEqual(['extensions'])
  expect(findRoutes('РАСПИС').map(route => route.id)).toEqual(['processes/schedule'])
})
