import { expect, it } from 'vitest'
import { offered } from './chat-routes'

it('offers a separate MCP chat only in the live profile', () => {
  const live = offered(true).map(([, name]) => name)
  expect(live).toContain('Чат с MCP')
  expect(live).toContain('Личный чат')
  expect(live).not.toContain('Вопросы по коду')
  const replay = offered(false).map(([, name]) => name)
  expect(replay).not.toContain('Чат с MCP')
  expect(replay).toContain('Вопросы по коду')
})
