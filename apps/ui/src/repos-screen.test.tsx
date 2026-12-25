import { expect, it } from 'vitest'
import type { LocalFolder } from '@flow/shared'
import { rows } from './repos-screen'

const id = (n: number) => String(n).padStart(32, '0')
const folder: LocalFolder = {
  id: '11111111-1111-4111-8111-111111111111', name: 'code', place: '~/code', state: 'ready', repositories: 2, truncated: false,
  skipped: { links: 0, modules: 0, devices: 0 },
  nodes: [
    { id: id(1), parent: null, name: 'code', kind: 'folder' },
    { id: id(2), parent: id(1), name: 'team', kind: 'folder' },
    { id: id(3), parent: id(2), name: 'pay-api', kind: 'repository' },
    { id: id(4), parent: id(3), name: 'money', kind: 'repository' },
    { id: id(5), parent: id(2), name: 'billing', kind: 'repository' },
  ],
}
const key = (n: number) => folder.id + ':' + id(n)

it('lays the folder out as a tree: only what is open, children in name order, nested repositories under theirs', () => {
  expect(rows([folder], new Set()).map(row => row.label)).toEqual(['code'])
  const open = rows([folder], new Set([key(1), key(2), key(3)]))
  expect(open.map(row => [row.label, row.level, row.repository, row.branch])).toEqual([
    ['code', 1, false, true], ['team', 2, false, true], ['billing', 3, true, false], ['pay-api', 3, true, true], ['money', 4, true, false]])
  // A closed branch hides everything below it.
  expect(rows([folder], new Set([key(1)])).map(row => row.label)).toEqual(['code', 'team'])
  // A missing folder is one row.
  expect(rows([{ ...folder, state: 'missing', nodes: [] }], new Set()).map(row => [row.label, row.branch])).toEqual([['code', false]])
})
