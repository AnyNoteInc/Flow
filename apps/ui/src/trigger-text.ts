import type { ScheduleTrigger, WorkflowTrigger } from '@flow/shared'

// Channels «Поток» no longer has (S8-03): an old process still names one in its trigger.
const channelNames = { mattermost: 'Mattermost', mail: 'Почта', telegram: 'Telegram' }

export type SchedulePlan = 'weekdays' | 'daily' | 'hourly' | 'custom'
const two = (value: string) => value.padStart(2, '0')
/** The expression as the fields of the form. Whatever they cannot say exactly is `custom`. */
export function schedulePlan(cron: string): { plan: SchedulePlan; time: string } {
  if (cron === '0 * * * *') return { plan: 'hourly', time: '09:00' }
  const [, minute, hour, days] = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5)$/.exec(cron) ?? []
  return minute && hour && days ? { plan: days === '*' ? 'daily' : 'weekdays', time: two(hour) + ':' + two(minute) } : { plan: 'custom', time: '09:00' }
}
export function planCron(plan: Exclude<SchedulePlan, 'custom'>, time: string) {
  if (plan === 'hourly') return '0 * * * *'
  const [hour, minute] = time.split(':').map(Number)
  return [minute, hour, '* *', plan === 'daily' ? '*' : '1-5'].join(' ')
}
/** «По будням в 09:00», or the expression itself: consent never rests on an approximate wording. */
export function scheduleText({ cron }: Pick<ScheduleTrigger, 'cron'>) {
  const { plan, time } = schedulePlan(cron)
  return plan === 'custom' ? 'cron ' + cron : plan === 'hourly' ? 'Каждый час' : (plan === 'daily' ? 'Ежедневно в ' : 'По будням в ') + time
}

export function triggerText(trigger: WorkflowTrigger) {
  switch (trigger.kind) {
    case 'manual': return 'Вручную'
    case 'chat': return 'Из чата'
    case 'message': return ['Сообщение', channelNames[trigger.source], trigger.connection, trigger.scope].join(' · ')
    case 'event': return trigger.source + ' · ' + trigger.event
    case 'schedule': return [scheduleText(trigger), trigger.timeZone,
      trigger.catchUp ? 'После сна выполнить один раз' : 'Пропускать во время сна'].join(' · ')
  }
}
