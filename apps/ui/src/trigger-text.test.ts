import { expect, it } from 'vitest'
import { triggerText } from './trigger-text'

it('keeps the exact expression, time zone and wake policy beside the name of a known preset', () => {
  const weekdays = { kind: 'schedule', cron: '0 9 * * 1-5', timeZone: 'Europe/Moscow', catchUp: true } as const
  expect(triggerText(weekdays)).toBe('По будням в 09:00 · 0 9 * * 1-5 · Europe/Moscow · После сна выполнить один раз')
  expect(triggerText({ ...weekdays, cron: '15 9 * * 2-4', timeZone: 'UTC', catchUp: false }))
    .toBe('15 9 * * 2-4 · UTC · Пропускать во время сна')
})
