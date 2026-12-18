import type { ActivityQuery, ActivityReport } from '@flow/shared'

const dayMs = 86_400_000
export type Selection = { date: string; hour?: number }
export const month = ['Янв', 'Фев', 'Мар', 'Апр', 'Май', 'Июн', 'Июл', 'Авг', 'Сен', 'Окт', 'Ноя', 'Дек']
export const weekdays = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс']
export const padded = (value: number) => String(value).padStart(2, '0')
export const today = (now = new Date()) => now.getFullYear() + '-' + padded(now.getMonth() + 1) + '-' + padded(now.getDate())
export const dateLabel = (day: string) => new Date(day).toLocaleDateString('ru-RU', {
  timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric',
})
export const weekday = (day: string) => (new Date(day).getUTCDay() + 6) % 7
export const shift = (date: string, days: number) => new Date(Date.parse(date) + days * dayMs).toISOString().slice(0, 10)

export function yearStart(to: string) {
  const date = new Date(to)
  const previous = date.getUTCFullYear() - 1
  if (to.endsWith('-02-29')) return previous + '-03-01'
  return shift(String(previous) + to.slice(4), 1)
}

export function calendar(query: ActivityQuery, report: ActivityReport) {
  const counts = new Map<string, number>()
  for (const { date, count } of report.entries) counts.set(date, (counts.get(date) ?? 0) + count)
  const byHour = new Map(report.hours.map(row => [row.date + '-' + row.hour, row.count]))
  const leading = weekday(query.from)
  const length = (Date.parse(query.to) - Date.parse(query.from)) / dayMs + 1
  const days = Array.from({ length }, (_, i) => {
    const date = shift(query.from, i)
    return { date, count: counts.get(date) ?? 0, week: Math.floor((i + leading) / 7) }
  })
  const weeks = Math.ceil((length + leading) / 7)
  const labels = days.filter(item => item.date.endsWith('-01') && item.week < weeks - 1)
    .map(item => ({ slot: item.week + 1, text: month[new Date(item.date).getUTCMonth()] }))
  const hours = days.slice(-7).map(({ date }) => ({
    date, values: Array.from({ length: 24 }, (_, hour) => byHour.get(date + '-' + hour) ?? 0),
  }))
  const max = Math.max(1, ...counts.values(), ...byHour.values())
  function tone(date: string, count: number) {
    if (!report.first || date < report.first) return 'gap'
    return count === 0 ? '0' : String(Math.max(1, Math.ceil(4 * Math.sqrt(count / max))))
  }
  return { leading, days, weeks, labels, hours, tone }
}
