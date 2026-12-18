import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { Sidebar } from './navigation'
import { inbox, inboxHistory, messages, resolveRoute, routes } from './routes'

it('keeps every hash route inside the current document', () => {
  for (const route of routes) {
    expect(resolveRoute(`#/${route.id}`)).toBe(route)
    const html = renderToStaticMarkup(<Sidebar route={route} />)
    expect(html.match(/aria-current="page"/g)).toHaveLength(1)
    const current = route === messages || route === inboxHistory ? inbox : route
    expect(html).toContain(`href="#/${current.id}" aria-current="page"`)
    expect(html).not.toMatch(/<a [^>]*href="(?!#\/)/)
  }
})

it('opens the inbox on startup or an unknown hash', () => {
  expect(resolveRoute('')).toBe(inbox)
  expect(resolveRoute('#/unknown')).toBe(inbox)
})
