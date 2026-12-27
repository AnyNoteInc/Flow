import type { WorkflowTrigger } from '@flow/shared'

// Channels «Поток» no longer has (S8-03): an old process still names one in its trigger.
const channelNames = { mattermost: 'Mattermost', mail: 'Почта', telegram: 'Telegram' }

export const schedulePresets = new Map([
  ['0 9 * * 1-5', 'По будням в 09:00'],
  ['0 9 * * *', 'Ежедневно в 09:00'],
  ['0 * * * *', 'Каждый час'],
])

export function triggerText(trigger: WorkflowTrigger) {
  switch (trigger.kind) {
    case 'manual': return 'Вручную'
    case 'chat': return 'Из чата'
    case 'message': return ['Сообщение', channelNames[trigger.source], trigger.connection, trigger.scope].join(' · ')
    case 'event': return trigger.source + ' · ' + trigger.event
    case 'schedule': {
      // Never approximate a custom expression when asking for consent.
      const label = schedulePresets.get(trigger.cron)
      return [label, trigger.cron, trigger.timeZone,
        trigger.catchUp ? 'После сна выполнить один раз' : 'Пропускать во время сна'].filter(Boolean).join(' · ')
    }
  }
}
