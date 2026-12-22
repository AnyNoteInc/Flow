import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { RouteSelect } from './chat-routes'

it('offers a separate MCP chat only in the live profile', () => {
  const render = (live: boolean) => renderToStaticMarkup(<RouteSelect generation={1} route={{ kind: 'personal' }}
    disabled={false} choose={vi.fn()} live={live} />)
  const live = render(true)
  expect(live).toContain('value="mcp">Чат с MCP')
  expect(live).toContain('Личный чат')
  expect(live).not.toContain('Вопросы по коду')
  const replay = render(false)
  expect(replay).not.toContain('Чат с MCP')
  expect(replay).toContain('Вопросы по коду')
})
