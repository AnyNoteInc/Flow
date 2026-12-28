import { expect, it } from 'vitest'
import { stepText, unfinished } from './chat-progress'

it('names what the agent does', () => {
  expect(stepText({ server: 'cua_repl', tool: 'js', title: 'Открываю Почту' })).toBe('Открываю Почту')
  expect(stepText({ server: 'cua_repl', tool: 'js' })).toBe('Работает с программой на компьютере')
  expect(stepText({ server: 'flow', tool: 'screen' })).toMatch(/освободит экран/)
  expect(stepText({ server: 'flow', tool: 'memory_search' })).toBe('Ищет в памяти')
  expect(stepText({ server: 'flow', tool: 'memory_save' })).toBe('Готовит запись в память')
  expect(stepText({ server: 'flow', tool: 'ext_tracker__search_issues' })).toBe('tracker · search_issues')
  expect(stepText({ server: 'flow', tool: 'something_new' })).toBe('something_new')
})

it('keeps a diagram as code until it is closed', () => {
  const open = 'Схема:\n```mermaid\ngraph TD\n  A-->'
  expect(unfinished(open)).toBe('Схема:\n```\ngraph TD\n  A-->')
  const closed = open + 'B\n```\nГотово'
  expect(unfinished(closed)).toBe(closed)
  expect(unfinished('```ts\nconst a')).toBe('```ts\nconst a')
})
