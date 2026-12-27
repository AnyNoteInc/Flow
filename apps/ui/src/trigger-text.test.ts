import { expect, it } from 'vitest'
import { planCron, schedulePlan, triggerText } from './trigger-text'

it('names an exact time and shows any other expression as it is, with the time zone and the wake policy', () => {
  const weekdays = { kind: 'schedule', cron: '0 9 * * 1-5', timeZone: 'Europe/Moscow', catchUp: true } as const
  expect(triggerText(weekdays)).toBe('По будням в 09:00 · Europe/Moscow · После сна выполнить один раз')
  expect(triggerText({ ...weekdays, cron: '15 9 * * 2-4', timeZone: 'UTC', catchUp: false }))
    .toBe('cron 15 9 * * 2-4 · UTC · Пропускать во время сна')
})
it('turns the fields of the form into an expression and back', () => {
  for (const [plan, time] of [['daily', '07:05'], ['weekdays', '18:30'], ['daily', '00:00']] as const)
    expect(schedulePlan(planCron(plan, time))).toEqual({ plan, time })
  expect(schedulePlan(planCron('hourly', '18:30')).plan).toBe('hourly')
  for (const cron of ['*/5 * * * *', '0 9 1 * *', '0 9,12 * * *', '0 9 * * 1']) expect(schedulePlan(cron).plan).toBe('custom')
})
