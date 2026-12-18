import type { ActivityReport } from '@flow/shared'
import { expect, it } from 'vitest'
import { calendar, shift, weekday, yearStart } from './activity-calendar'

it('uses local civil dates, including leap day, partial weeks and the final day of the year', () => {
  expect(yearStart('2024-02-29')).toBe('2023-03-01')
  expect(yearStart('2025-02-28')).toBe('2024-02-29')
  expect(weekday('2024-01-01')).toBe(0)
  expect(shift('2024-03-10', 1)).toBe('2024-03-11')
  expect(shift('2024-11-03', 1)).toBe('2024-11-04')
  const data = calendar({ from: '2012-01-01', to: '2012-12-31', who: 'all' }, {
    first: '2012-10-10',
    entries: [{ date: '2012-12-31', group: 'demo', count: 2 }, { date: '2012-12-31', group: 'billing', count: 3 }],
    hours: [{ date: '2012-12-31', hour: 23, count: 3 }],
  } as ActivityReport)
  expect(data.weeks).toBe(54)
  expect(data.days).toHaveLength(366)
  expect(data.days.at(-1)).toMatchObject({ date: '2012-12-31', count: 5 })
  expect(data.hours).toHaveLength(7)
  expect(data.hours.at(-1)?.values[23]).toBe(3)
  expect(data.tone('2012-01-01', 0)).toBe('gap')
  expect(data.tone('2012-12-01', 0)).toBe('0')
  expect(data.tone('2012-12-31', 5)).toBe('4')
})
