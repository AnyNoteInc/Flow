import { useEffect, useRef, useState } from 'react'
import { Button, Notice } from '@flow/design-system'
import type { LocalFolder, LocalNode, LocalRepository, KnownBranch, KnownBranches, LocalBranch, ViewAnswer, ViewRefusal } from '@flow/shared'
import type { useBranches } from './branches'

/** The core's bridge; a call without it fails like a refused one. */
export function api() {
  const flow = window.flow
  if (!flow) throw new Error('No bridge')
  return flow
}

type RepoTab = 'overview' | 'code' | 'branches' | 'history' | 'terminal' | 'options'
/** What «Код» shows: the folder as it is on disk, a branch or a commit of the person, or Flow's copy of a branch, the only one to edit. */
export type Source = { kind: 'disk' } | { kind: 'branch'; name: string } | { kind: 'commit'; id: string } | { kind: 'copy'; id: string }
export interface RepoPlace {
  tab: RepoTab
  /** `fresh`: the person makes this file. */
  code: { source: Source; path?: string; fresh?: boolean }
  history: { from?: { commit: string; name: string }; commit?: string }
  /** The copy that is open on «Ветки» and in «Терминал». */
  copy?: string
}
export type Info = Extract<LocalRepository, { state: 'ready' }>
/** What the person wants to do in a copy: take this branch, and then open this file. */
export type WorkSeed = { branch?: string; path?: string }
export interface Repo {
  generation: number; folder: LocalFolder; node: LocalNode
  ref: { generation: number; folder: string; node: string }
  info: Info; branches: ReturnType<typeof useBranches>; refs: View<KnownBranches>
  /** Grows when the repository is read anew: views that are open read again too. */
  serial: number
  at: RepoPlace; go: (place: Partial<RepoPlace>) => void; work: (seed?: WorkSeed) => void
}

const kept = new Map<string, unknown>()
/** State that stays when its screen goes away: another section, or a new chat that renews the owner (S8-12). In this window only. */
export function useKept<T>(key: string, first: T) {
  const [value, set] = useState<T>(() => kept.has(key) ? kept.get(key) as T : first)
  useEffect(() => { kept.set(key, value) }, [key, value])
  return [value, set] as const
}

/** `failed`: the call itself did not go through. */
export type ViewReason = ViewRefusal | 'failed'
export interface View<T> { value?: T; reason?: ViewReason; reload: () => void }
/**
 * One view of a repository. `key` says what is shown: another key starts empty, and no key asks nothing. A new `serial`
 * reads the same again while the old answer stays on the screen; when that fails, it stays next to the reason.
 */
export function useView<T>(key: string | undefined, read: () => Promise<ViewAnswer<T>>, serial = 0): View<T> {
  const [answer, set] = useState<{ key: string; value?: T; reason?: ViewReason }>()
  const [again, retry] = useState(0)
  const fail = (reason: ViewReason) => set(previous => ({ key: key!, reason, ...previous?.key === key && previous?.value !== undefined && { value: previous.value } }))
  const ask = useRef(read)
  useEffect(() => { ask.current = read })
  useEffect(() => {
    if (key === undefined) return
    let live = true, timer: ReturnType<typeof setTimeout> | undefined
    const start = () => void Promise.resolve().then(() => ask.current()).then(result => {
      if (!live) return
      if (result.ok) set({ key, value: result.value })
      // A newer question of the same kind went first. This one is still on the screen, so it is asked again.
      else if (result.reason === 'replaced') timer = setTimeout(start, 400)
      else fail(result.reason)
    }, () => { if (live) fail('failed') })
    start()
    return () => { live = false; clearTimeout(timer) }
  }, [key, serial, again])
  const current = answer?.key === key ? answer : undefined
  return { value: current?.value, reason: current?.reason, reload: () => retry(value => value + 1) }
}

const problems: Record<Exclude<ViewReason, 'replaced'>, string> = {
  missing: 'Репозитория нет на месте. Обновите папку в списке слева.',
  foreign: 'Данные Git этого репозитория лежат вне выбранной папки, поэтому «Поток» их не читает.',
  gone: 'Этого в репозитории больше нет: он изменился.',
  git: 'Git не смог это прочитать.',
  time: 'Git не успел ответить: репозиторий большой или компьютер занят.',
  large: 'Данных слишком много, чтобы показать их здесь.',
  failed: 'Не удалось получить ответ.',
}
export const problemText = (reason: ViewReason) => reason === 'replaced' ? '' : problems[reason]
export function ViewProblem({ view }: { view: Pick<View<unknown>, 'reason' | 'reload'> }) {
  if (!view.reason) return null
  const again = !['foreign', 'large'].includes(view.reason)
  return <Notice kind="warning" action={again && <Button variant="text" onClick={view.reload}>Повторить</Button>}>{problemText(view.reason)}</Notice>
}

export const plural = (count: number, one: string, few: string, many: string) => {
  const tail = count % 100, last = count % 10
  return count.toLocaleString('ru-RU') + ' ' + (tail > 10 && tail < 20 ? many : last === 1 ? one : last >= 2 && last <= 4 ? few : many)
}
export const files = (count: number) => plural(count, 'файл', 'файла', 'файлов')
export const commits = (count: number) => plural(count, 'коммит', 'коммита', 'коммитов')
export function size(bytes: number) {
  const units = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ']
  let at = 0, value = bytes
  while (value >= 1024 && at < units.length - 1) { value /= 1024; at++ }
  return value.toLocaleString('ru-RU', { maximumFractionDigits: value < 10 && at ? 1 : 0 }) + ' ' + units[at]
}
const midnight = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
/** A date as people say it: the hour of today, «вчера», the days of a week, then the day itself. */
export function dayWords(iso: string, now = new Date()) {
  const date = new Date(iso), days = Math.round((midnight(now) - midnight(date)) / 86_400_000)
  if (days === 0) return date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
  if (days === 1) return 'вчера'
  if (days > 1 && days < 7) return plural(days, 'день', 'дня', 'дней') + ' назад'
  return date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', ...date.getFullYear() !== now.getFullYear() && { year: 'numeric' } }).replace(' г.', '')
}
export const fullDate = (iso: string) => new Date(iso).toLocaleString('ru-RU', { dateStyle: 'long', timeStyle: 'short' })
export const When = ({ date }: { date: string }) => <time dateTime={date} title={fullDate(date)}>{dayWords(date)}</time>

/** The state of the folder in one line: «main · 3 изменения · впереди на 2». */
export function stateLine({ branch, head, changes, upstream }: Info) {
  const count = changes.files.length
  return [branch ?? 'не на ветке', !head && 'коммитов пока нет',
    count > 0 ? plural(count, 'изменение', 'изменения', 'изменений') + (changes.truncated ? ' или больше' : '') : changes.truncated && 'Git не смог перечислить изменения',
    upstream?.gone && 'на сервере ветки больше нет',
    !!upstream?.track?.ahead && 'впереди на ' + upstream.track.ahead, !!upstream?.track?.behind && 'позади на ' + upstream.track.behind].filter(Boolean).join(' · ')
}

/** Flow's copies that came from this branch of the person, or from the branch of a remote it follows. */
export const copiesOf = (branch: Pick<KnownBranch, 'name' | 'upstream'>, copies: readonly LocalBranch[]) => copies.filter(copy => {
  const from = copy.baseRemote === null ? copy.base : copy.baseRemote + '/' + copy.base
  return from === branch.name || (copy.baseRemote !== null && from === branch.upstream)
})
