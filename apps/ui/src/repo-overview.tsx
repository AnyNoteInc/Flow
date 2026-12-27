import { Button } from '@flow/design-system'
import type { ChangedFile, RepositoryActivity, RepositoryStats } from '@flow/shared'
import { dateLabel, month, shift, weekday, weekdays } from './activity-calendar'
import { ChangedFiles } from './diff'
import { Markdown } from './markdown'
import { api, commits, size, useView, ViewProblem, When, type Repo } from './repo-data'

// S8-12: what the repository is at a glance. The state of the folder comes first; what git has to count fills its place later.

const shownLanguages = 5
/** The largest languages, each with its share; the rest together. */
export function languageShares(languages: RepositoryStats['languages']) {
  const all = languages.reduce((sum, item) => sum + item.bytes, 0)
  if (!all) return []
  const first = languages.slice(0, languages.length > shownLanguages + 1 ? shownLanguages : shownLanguages + 1)
  const rest = all - first.reduce((sum, item) => sum + item.bytes, 0)
  return [...first, ...rest > 0 ? [{ name: 'Другие', bytes: rest }] : []].map((item, index) => ({ name: item.name, share: item.bytes / all, slot: index < shownLanguages && item.name !== 'Другие' ? index + 1 : 0 }))
}
const percent = (share: number) => share < .01 ? 'меньше 1%' : Math.round(share * 100) + '%'

/** A year by weeks, Monday first. The first and the last week may be short. */
export function yearOf({ from, to, days }: RepositoryActivity) {
  const counts = new Map(days.map(day => [day.date, day.commits]))
  const lead = weekday(from), length = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1
  const cells = Array.from({ length }, (_, index) => { const date = shift(from, index); return { date, commits: counts.get(date) ?? 0, week: Math.floor((index + lead) / 7) } })
  const weeks = Array.from({ length: Math.ceil((length + lead) / 7) }, () => ({ from: '', to: '', commits: 0 }))
  for (const cell of cells) {
    const week = weeks[cell.week]!
    week.from ||= cell.date
    week.to = cell.date
    week.commits += cell.commits
  }
  const months = cells.filter(cell => cell.date.endsWith('-01') && cell.week < weeks.length - 1).map(cell => ({ week: cell.week, text: month[Number(cell.date.slice(5, 7)) - 1]! }))
  const most = Math.max(1, ...counts.values())
  return { lead, cells, weeks, months, level: (count: number) => count ? Math.max(1, Math.ceil(4 * Math.sqrt(count / most))) : 0 }
}

export function OverviewTab({ repo }: { repo: Repo }) {
  const { info, ref, serial } = repo
  const { files, truncated } = info.changes
  const stats = useView('stats', () => api().repos.stats(ref), serial)
  const activity = useView('activity', () => api().repos.activity(ref), serial)
  return <div className="repo-overview">
    <Numbers stats={stats.value} />
    <ViewProblem view={stats} />
    {(files.length > 0 || truncated) && <section aria-label="Изменения без коммита">
      <h3>Изменения без коммита</h3>
      <Changes repo={repo} files={files} />
      {!files.length ? <p className="repos-quiet">Git не смог перечислить изменения папки. Обновите сведения или посмотрите их в своём Git.</p> :
        truncated && <p className="repos-quiet">Показаны не все изменения.</p>}
    </section>}
    <section aria-label="Активность за год">
      <h3>Активность за год{activity.value && <small>{commits(activity.value.total)} во всех ветках</small>}</h3>
      {activity.reason ? <ViewProblem view={activity} /> : <Year activity={activity.value} />}
      {activity.value?.truncated && <p className="repos-quiet">Коммитов очень много: посчитаны последние, начало года показано не полностью.</p>}
    </section>
    {stats.value && stats.value.authors.length > 0 && <Authors stats={stats.value} />}
    {info.head && <Latest repo={repo} head={info.head.id} />}
    <Readme repo={repo} />
  </div>
}

function Numbers({ stats }: { stats?: RepositoryStats }) {
  const number = (value: number | null | undefined, text = (count: number) => count.toLocaleString('ru-RU')) => value === undefined ? '…' : value === null ? 'не посчитано' : text(value)
  const shares = languageShares(stats?.languages ?? [])
  return <section aria-label="Статистика" className="repo-numbers">
    <dl>{([['Коммиты', number(stats?.commits)], ['Авторы', number(stats?.people)], ['Файлы', number(stats?.files)], ['Строки', number(stats?.lines)], ['Размер', number(stats?.bytes, size)]] as const)
      .map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
    {shares.length > 0 && <div className="repo-languages">
      <div aria-hidden>{shares.map(item => <i key={item.name} data-slot={item.slot} style={{ flexGrow: item.share }} title={item.name + ' ' + percent(item.share)} />)}</div>
      <ul aria-label="Языки">{shares.map(item => <li key={item.name}><i data-slot={item.slot} aria-hidden />{item.name} <span>{percent(item.share)}</span></li>)}</ul>
    </div>}
    {stats?.shallow && <p className="repos-quiet">В папке только часть истории: числа посчитаны по ней.</p>}
  </section>
}

function Changes({ repo, files }: { repo: Repo; files: readonly ChangedFile[] }) {
  return files.length ? <ChangedFiles label="Изменённые файлы" files={files} serial={repo.serial} read={path => api().repos.change({ ...repo.ref, path })} /> : null
}

function Year({ activity }: { activity?: RepositoryActivity }) {
  // The place is kept while git counts, so that nothing below jumps.
  if (!activity) return <div className="repo-year" data-empty><p className="repos-quiet" role="status">Считаем коммиты…</p></div>
  const { lead, cells, weeks, months, level } = yearOf(activity)
  const busiest = weeks.reduce((most, week) => week.commits > most.commits ? week : most)
  const words = 'Коммитов за год: ' + activity.total + (busiest.commits ? `. Больше всего за неделю: ${busiest.commits}, ${dateLabel(busiest.from)} — ${dateLabel(busiest.to)}` : '')
  const columns = { gridTemplateColumns: `repeat(${weeks.length}, minmax(0, 1fr))` }
  return <div className="repo-year" role="img" aria-label={words}>
    <div className="year-weekdays">{weekdays.map((day, index) => <span key={day}>{index % 2 ? '' : day}</span>)}</div>
    <div className="year-days" style={columns}>
      {Array.from({ length: lead }, (_, index) => <span key={index} />)}
      {cells.map(cell => <i key={cell.date} data-level={level(cell.commits)} title={dateLabel(cell.date) + ': ' + (cell.commits ? commits(cell.commits) : 'нет коммитов')} />)}
    </div>
    <div className="year-months" style={columns}>{months.map(({ week, text }) => <span key={week} style={{ gridColumn: week + 1 }}>{text}</span>)}</div>
    <span className="year-label">Недели</span>
    <div className="year-weeks" style={columns}>{weeks.map(week => <span key={week.from} title={`${dateLabel(week.from)} — ${dateLabel(week.to)}: ${week.commits ? commits(week.commits) : 'нет коммитов'}`}>
      {week.commits > 0 && <i style={{ height: Math.max(6, week.commits / busiest.commits * 100) + '%' }} />}</span>)}</div>
  </div>
}

function Authors({ stats }: { stats: RepositoryStats }) {
  const shown = stats.authors.slice(0, 5), most = shown[0]!.commits, rest = (stats.people ?? 0) - shown.length
  return <section aria-label="Авторы"><h3>Авторы{rest > 0 && <small>и ещё {rest}</small>}</h3>
    <ul className="repo-authors">{shown.map(author => <li key={author.name}>
      <span title={author.name}>{author.name || 'Без имени'}</span><i aria-hidden><b style={{ width: author.commits / most * 100 + '%' }} /></i><small>{commits(author.commits)}</small></li>)}</ul>
  </section>
}

function Latest({ repo, head }: { repo: Repo; head: string }) {
  const view = useView(head, () => api().repos.log({ ...repo.ref, skip: 0, from: head }))
  const open = (id?: string) => repo.go({ tab: 'history', history: { commit: id } })
  return <section aria-label="Последние коммиты">
    <h3>Последние коммиты<Button variant="text" onClick={() => open()}>Вся история</Button></h3>
    <ViewProblem view={view} />
    {!view.value && !view.reason && <p className="repos-quiet" role="status">Читаем историю…</p>}
    {view.value && <ul className="repo-latest">{view.value.commits.slice(0, 5).map(commit => <li key={commit.id}>
      <button type="button" onClick={() => open(commit.id)}><span title={commit.subject}>{commit.subject || 'Без описания'}</span><small>{commit.author}</small><small><When date={commit.date} /></small></button>
    </li>)}</ul>}
  </section>
}

function Readme({ repo }: { repo: Repo }) {
  const { ref, serial } = repo
  const root = useView('files', () => api().repos.files({ ...ref, commit: null, dir: '' }), serial)
  const name = root.value?.entries.filter(entry => entry.kind === 'file' && /^readme(?:\.(?:md|markdown|txt))?$/i.test(entry.name)).sort((a, b) => b.name.length - a.name.length)[0]?.name
  const view = useView(name, () => api().repos.file({ ...ref, commit: null, path: name! }), serial)
  if (view.value?.kind !== 'text' || !view.value.text.trim()) return null
  return <section aria-label="README" className="repo-readme">{/\.(?:md|markdown)$/i.test(name!) ? <Markdown text={view.value.text} html={false} /> : <pre>{view.value.text}</pre>}</section>
}
