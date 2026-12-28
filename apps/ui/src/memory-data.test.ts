import type { MemoryAreaRow, MemorySource } from '@flow/shared'
import { expect, it } from 'vitest'
import { addressOf, placeOf } from './memory'
import { areaName, problemText, sourceOf } from './memory-data'
import { targets } from './memory-form'

const row = (scope: MemoryAreaRow['scope'], title: string, more = {}): MemoryAreaRow => ({ scope, title, count: 0, changedAt: null, ...more })
const place = (query: string) => placeOf(new URLSearchParams(query))

it('opens the part an address names, also by the links of earlier versions', () => {
  expect(place('')).toMatchObject({ tab: 'all', key: null, id: null })
  expect(place('tab=processes').tab).toBe('workflow')
  expect(place('id=m-1')).toMatchObject({ tab: 'all', id: 'm-1' })
  expect(place('kind=nothing').tab).toBe('all')
  expect(place('kind=codex&store=chat&file=MEMORY.md&find=два')).toMatchObject({ tab: 'codex', store: 'chat', file: 'MEMORY.md', find: 'два' })
  expect(place(addressOf('topic', 'pochta').split('?')[1]!)).toMatchObject({ tab: 'topic', key: 'pochta' })
  expect(addressOf('all')).toBe('#/memory')
})

it('offers a new matter first, then what exists, and says who will not see the note', () => {
  const areas = [row({ kind: 'repo', key: 'billing' }, 'billing', { closed: true }), row({ kind: 'user' }, 'Предпочтения'), row({ kind: 'topic', key: 'pochta' }, 'Почта')]
  expect(targets(areas).map(({ label, description }) => [label, description])).toEqual([['Новое дело', undefined], ['Почта', 'Дело'],
    ['Предпочтения', 'Учитывают все процессы'], ['billing', 'Репозиторий · агенты заметку не увидят']])
  expect(areaName({ kind: 'topic', key: 'pochta' }, areas)).toBe('Дело «Почта»')
  expect(areaName({ kind: 'topic', key: 'gone' }, areas)).toBe('Дело «gone»')
})

it('links a note only to what can be opened', () => {
  const session = '019cb300-0000-7000-8000-000000000001', source = (value: Partial<MemorySource>) => sourceOf({ id: session, internal: false, external: 'yes', ...value } as MemorySource)
  expect(source({ kind: 'chat', session })).toEqual({ label: 'из чата', href: '#/overview?session=' + session })
  expect(source({ kind: 'chat', id: 'manual' })).toEqual({ label: 'написали вы' })
  expect(source({ kind: 'step', step: session })).toEqual({ label: 'из прогона', href: '#/processes?run=' + session + '&step=' + session })
  expect(source({ kind: 'mail', id: 'digest' })).toEqual({ label: 'из почты' })
  expect(source({ kind: 'message' })).toEqual({ label: 'из переписки' })
})

it('names the file, the line and the reason of a problem', () => {
  expect(problemText({ file: 'memory/user.md', line: 4, reason: 'secret' })).toBe('memory/user.md, строка 4: похоже на пароль или ключ')
})
