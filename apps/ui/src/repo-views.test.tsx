import { expect, it } from 'vitest'
import type { KnownBranch, LocalBranch, RepositoryListing } from '@flow/shared'
import { diffBody, diffLines } from './diff'
import { foldersOf, treeRows } from './file-tree'
import { copiesOf, dayWords, files, size, stateLine, type Info } from './repo-data'
import { languageShares, yearOf } from './repo-overview'

const change = { path: 'a', status: 'modified' as const, binary: false }
const info = (value: Partial<Info>): Info => ({ state: 'ready', place: '~/code/pay', branch: 'main', head: { id: 'a'.repeat(40), subject: 's', author: 'a', date: '2026-01-01T00:00:00Z' },
  upstream: null, remote: null, changes: { files: [], truncated: false }, ...value } as Info)

it('says the state of the folder in one line, and never takes a failure of git for «без изменений»', () => {
  expect(stateLine(info({}))).toBe('main')
  expect(stateLine(info({ changes: { files: [change, change, change], truncated: false }, upstream: { name: 'origin/main', gone: false, track: { ahead: 2, behind: 0 } } })))
    .toBe('main · 3 изменения · впереди на 2')
  expect(stateLine(info({ changes: { files: [change], truncated: true } }))).toBe('main · 1 изменение или больше')
  expect(stateLine(info({ changes: { files: [], truncated: true } }))).toBe('main · Git не смог перечислить изменения')
  expect(stateLine(info({ branch: null, upstream: { name: 'origin/main', gone: true, track: null } }))).toBe('HEAD не на ветке · на сервере ветки больше нет')
  expect(stateLine(info({ head: null }))).toBe('main · коммитов пока нет')
})

it('names counts, sizes and dates the way people do', () => {
  expect([1, 3, 11, 25, 101].map(files)).toEqual(['1 файл', '3 файла', '11 файлов', '25 файлов', '101 файл'])
  expect([0, 1023, 1536, 15 * 1024 ** 2].map(size)).toEqual(['0 Б', '1 023 Б'.replace(' ', '\u00a0'), '1,5 КБ', '15 МБ'])
  const now = new Date(2026, 11, 26, 12), at = (...parts: [number, number, number, number]) => dayWords(new Date(...parts).toISOString(), now)
  expect([at(2026, 11, 26, 9), at(2026, 11, 25, 23), at(2026, 11, 22, 1)]).toEqual(['09:00', 'вчера', '4 дня назад'])
  expect(at(2026, 10, 3, 1)).toMatch(/^3 нояб\.?$/)
  expect(at(2025, 10, 3, 1)).toMatch(/^3 нояб\.? 2025$/)
})

it('shows a copy on the branch it came from, local or of a remote', () => {
  const copy = (id: string, base: string, baseRemote: string | null) => ({ id, base, baseRemote }) as LocalBranch
  const branch = (name: string, upstream: string | null = null) => ({ name, upstream }) as KnownBranch
  const copies = [copy('1', 'main', null), copy('2', 'main', 'origin'), copy('3', 'fix', 'origin')]
  const ids = (item: KnownBranch) => copiesOf(item, copies).map(value => value.id)
  expect(ids(branch('main', 'origin/main'))).toEqual(['1', '2'])
  expect(ids(branch('main'))).toEqual(['1'])
  expect(ids(branch('origin/fix'))).toEqual(['3'])
  // A local branch that only shares the name with one of a remote it does not follow.
  expect(ids(branch('fix'))).toEqual([])
})

it('lays out the files that are open, and says where a folder is cut, still read or could not be', () => {
  const entry = (name: string, kind: 'folder' | 'file' = 'file') => ({ name, kind }) as RepositoryListing['entries'][number]
  const root = { entries: [entry('src', 'folder'), entry('README.md')], truncated: false }
  const text = (rows: ReturnType<typeof treeRows>) => rows.map(row => [row.level, row.entry ? row.path : row.note])
  expect(text(treeRows(new Map([['', root]]), new Set()))).toEqual([[1, 'src'], [1, 'README.md']])
  expect(text(treeRows(new Map([['', root]]), new Set(['src'])))).toEqual([[1, 'src'], [2, 'Читаем…'], [1, 'README.md']])
  expect(text(treeRows(new Map([['', root], ['src', { entries: [entry('App.java')], truncated: true }]]), new Set(['src']))))
    .toEqual([[1, 'src'], [2, 'src/App.java'], [2, 'Показаны первые 1.'], [1, 'README.md']])
  expect(text(treeRows(new Map<string, typeof root | 'time'>([['', root], ['src', 'time']]), new Set(['src'])))[1]![1]).toMatch(/^Git не успел/)
  expect(foldersOf('src/main/App.java')).toEqual(['src', 'src/main'])
  expect(foldersOf('README.md')).toEqual([])
})

it('shares the bar among the largest languages and puts the rest together', () => {
  const language = (name: string, bytes: number) => ({ name, bytes })
  expect(languageShares([])).toEqual([])
  expect(languageShares([language('Java', 75), language('SQL', 25)])).toEqual([{ name: 'Java', share: .75, slot: 1 }, { name: 'SQL', share: .25, slot: 2 }])
  // One more than there are colours is named rather than hidden behind «Другие».
  const six = languageShares('ABCDEF'.split('').map(name => language(name, 10)))
  expect(six.map(item => [item.name, item.slot])).toEqual([['A', 1], ['B', 2], ['C', 3], ['D', 4], ['E', 5], ['F', 0]])
  const many = languageShares('ABCDEFGH'.split('').map(name => language(name, 10)))
  expect(many.map(item => item.name)).toEqual(['A', 'B', 'C', 'D', 'E', 'Другие'])
  expect(many.reduce((sum, item) => sum + item.share, 0)).toBeCloseTo(1)
})

it('lays a year out by weeks from Monday, with every commit in its week', () => {
  // 2026-12-26 is a Saturday, 2025-12-27 too.
  const year = yearOf({ from: '2025-12-27', to: '2026-12-26', total: 6, truncated: false, days: [{ date: '2025-12-28', commits: 1 }, { date: '2025-12-29', commits: 1 }, { date: '2026-12-26', commits: 4 }] })
  expect(year.lead).toBe(5)
  expect(year.cells).toHaveLength(365)
  expect(year.weeks[0]).toEqual({ from: '2025-12-27', to: '2025-12-28', commits: 1 })
  expect(year.weeks[1]).toEqual({ from: '2025-12-29', to: '2026-01-04', commits: 1 })
  expect(year.weeks.at(-1)).toEqual({ from: '2026-12-21', to: '2026-12-26', commits: 4 })
  expect(year.weeks.reduce((sum, week) => sum + week.commits, 0)).toBe(6)
  expect([0, 1, 4].map(year.level)).toEqual([0, 2, 4])
  expect(year.months.map(item => item.text).slice(0, 2)).toEqual(['Янв', 'Фев'])
})

it('reads a removed line that starts with dashes as removed, and leaves out what the row above says', () => {
  const text = 'diff --git a/q.sql b/q.sql\nindex 1..2 100644\n--- a/q.sql\n+++ b/q.sql\n@@ -1,2 +1,2 @@\n--- old remark\n+++ new\n same\n'
  expect(diffLines(text).map(row => row.kind)).toEqual(['meta', 'meta', 'meta', 'meta', 'hunk', 'removed', 'added', 'context'])
  expect(diffLines(diffBody(text)).map(row => row.kind)).toEqual(['hunk', 'removed', 'added', 'context'])
  // Only the mode changed: that is all there is to show.
  const mode = 'diff --git a/run b/run\nold mode 100644\nnew mode 100755\n'
  expect(diffBody(mode)).toBe(mode)
})
