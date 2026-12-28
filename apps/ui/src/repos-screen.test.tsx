import { expect, it } from 'vitest'
import type { LocalFolder } from '@flow/shared'
import { renderToStaticMarkup } from 'react-dom/server'
import { chosen, confirmedNotice, MissingFolder, rows } from './repos-screen'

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

it('keeps a folder chosen when it or its chosen node goes missing, so that it can still be managed', () => {
  const pick = (n: number) => ({ folder: folder.id, node: id(n) })
  expect(chosen([folder], pick(3))).toMatchObject({ row: key(3), node: { name: 'pay-api' } })
  // The node is gone after a new walk: its folder is chosen.
  expect(chosen([folder], pick(9))).toMatchObject({ row: key(1), node: { name: 'code' } })
  // The folder is gone: its only row is chosen, whatever was chosen in it, and it comes back as itself.
  const missing: LocalFolder = { ...folder, state: 'missing', nodes: [] }
  expect(chosen([missing], pick(3))).toEqual({ row: folder.id + ':root', folder: missing, node: undefined })
  expect(rows([missing], new Set()).map(row => row.id)).toEqual([folder.id + ':root'])
  expect(chosen([folder], { folder: folder.id, node: '' })?.row).toBe(key(1))
})

it('starts with the first folder, goes back to it after a chosen folder left the list, and has nothing to show without folders', () => {
  expect(chosen([folder], undefined)).toMatchObject({ row: key(1), folder: { name: 'code' }, node: { name: 'code' } })
  // The root of every folder has the same id.
  expect(chosen([folder], { folder: '22222222-2222-4222-8222-222222222222', node: id(1) })).toMatchObject({ row: key(1) })
  expect(chosen([], { folder: folder.id, node: id(3) })).toBeUndefined()
})

it('offers to point at a missing folder again and says what stays and what is closed anew', () => {
  const care = { busy: false, scan: async () => {}, confirm: () => {}, remove: () => {}, held: false, release: () => {}, removeAll: () => {} }
  const missing: LocalFolder = { ...folder, state: 'missing', nodes: [] }
  const html = renderToStaticMarkup(<MissingFolder folder={missing} care={care} />)
  expect(html).toContain('Указать папку заново')
  expect(html).toContain('неотправленные коммиты сохранятся')
  expect(html).toContain('Доступ Codex к коду её репозиториев закроется')
  expect(html).not.toContain('добавьте снова')
  expect(renderToStaticMarkup(<MissingFolder folder={missing} care={{ ...care, busy: true }} />).match(/disabled=""/g)).toHaveLength(3)
  expect(confirmedNotice(folder)).toMatch(/^Папка снова узнана.*Codex больше не видит код/)
  expect(confirmedNotice(missing)).toMatch(/пока не отвечает.*Codex больше не видит код/)
})
