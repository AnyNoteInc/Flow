import { expect, it } from 'vitest'
import { sessionGroup } from './chat-sessions'

it('groups sessions by local days and keeps pinned ones first', () => {
  const now = new Date(2026, 11, 21, 0, 30)
  const group = (date: Date, pinned = false) => sessionGroup({ pinned, updatedAt: date.toISOString() }, now)
  expect(group(new Date(2026, 11, 21, 0, 5))).toBe('Сегодня')
  expect(group(new Date(2026, 11, 20, 23, 59))).toBe('Вчера')
  expect(group(new Date(2026, 11, 19, 23, 59))).toBe('За неделю')
  expect(group(new Date(2026, 11, 15, 0, 0))).toBe('За неделю')
  expect(group(new Date(2026, 11, 14, 23, 59))).toBe('Ранее')
  expect(group(new Date(2025, 0, 1), true)).toBe('Закреплённые')
})
