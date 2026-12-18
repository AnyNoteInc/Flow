import { useMemo, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { Card } from '@flow/design-system'
import type { ActivityQuery, ActivityReport } from '@flow/shared'
import { calendar, dateLabel, padded, weekday, weekdays, type Selection } from './activity-calendar'

type Input = { query: ActivityQuery; report: ActivityReport; select: (cell: Selection) => void }
function move(event: KeyboardEvent, horizontal: number, vertical: number) {
  const delta = { ArrowRight: horizontal, ArrowLeft: -horizontal, ArrowUp: -vertical, ArrowDown: vertical }[event.key]
  if (!delta || !(event.target instanceof HTMLButtonElement)) return
  const grid = event.currentTarget.querySelectorAll('button')
  const target = grid[Array.from(grid).indexOf(event.target) + delta]
  event.preventDefault()
  target?.focus()
}

export function ActivityMap({ query, report, select }: Input) {
  const { days, weeks, hours, labels, tone } = useMemo(() => calendar(query, report), [query, report])
  const [focus, setFocus] = useState(query.to)
  const [hourFocus, setHourFocus] = useState(query.to + '-12')
  const unavailable = !report.first || report.first > query.from
  function cell(date: string, count: number, hour?: number) {
    const value = tone(date, count)
    const time = hour === undefined ? '' : ' · ' + padded(hour) + ':00'
    const label = dateLabel(date) + time + ' · ' + (value === 'gap' ? 'История недоступна' : 'Действий ' + count)
    const id = date + (hour === undefined ? '' : '-' + hour)
    return <button type="button" key={id} className="activity-cell" aria-label={label} title={label}
      data-date={date} data-hour={hour} data-level={value} data-count={count} aria-haspopup="dialog"
      tabIndex={id === (hour === undefined ? focus : hourFocus) ? 0 : -1}
      onFocus={() => (hour === undefined ? setFocus : setHourFocus)(id)}
      onClick={() => select({ date, hour })} />
  }
  return <>
    <Card className="activity-calendar" aria-label="Календарь за год">
      <header><h2>За год</h2><span>{dateLabel(query.from)} — {dateLabel(query.to)}</span></header>
      <div className="activity-scroll">
        <div className="activity-year" style={{ '--weeks': weeks } as CSSProperties}>
          <div className="activity-months" aria-hidden>{labels.map(label => <span key={label.slot} style={{ gridColumn: label.slot }}>
            {label.text}</span>)}</div>
          <div className="activity-weekdays" aria-hidden>
            {weekdays.map((day, i) => <span key={day}>{i % 2 ? '' : day}</span>)}
          </div>
          <div className="activity-days" role="group" aria-label="Дни года" onKeyDown={e => move(e, 7, 1)}>
            {Array.from({ length: weekday(query.from) }, (_, i) => <span key={i} />)}
            {days.map(({ date, count }) => cell(date, count))}
          </div>
        </div>
      </div>
      <div className="activity-legend">
        <span>Выберите день, чтобы увидеть события</span>
        {unavailable && <span className="activity-gap-key"><i data-level="gap" />Нет истории</span>}
        Меньше{[0, 1, 2, 3, 4].map(level => <i key={level} data-level={level} />)}Больше
      </div>
      {(unavailable || report.recovered > 0) && <p className="activity-coverage">
        {report.recovered > 0 && <>Восстановлено из журналов · {report.recovered}. </>}
        {report.first && unavailable ? <>До {dateLabel(report.first)} нет сохранённых данных.</> :
          !report.first ? 'Сохранённых данных пока нет.' : null}
        {' '}После сброса доступны только события, оставшиеся в журналах.
      </p>}
    </Card>
    <Card className="activity-hours" aria-label="Неделя по часам">
      <header><h2>Последние 7 дней</h2><span>{report.timeZone}</span></header>
      <div className="activity-scroll">
        <div className="weekly-grid" role="group" aria-label="Часы недели" onKeyDown={e => move(e, 1, 24)}>
          <div className="week-line" aria-hidden><span />
            {hours[0]?.values.map((_, hour) => <span key={hour}>{hour % 3 ? '' : padded(hour)}</span>)}</div>
          {hours.map(({ date, values }) => <div key={date} className="week-line">
            <span>{weekdays[weekday(date)]} {date.slice(-2)}</span>
            {values.map((count, i) => cell(date, count, i))}
          </div>)}
        </div>
      </div>
    </Card>
  </>
}
