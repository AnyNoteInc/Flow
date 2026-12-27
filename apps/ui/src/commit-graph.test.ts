import { expect, it } from 'vitest'
import { graphRows, graphWidth, type GraphRow } from './commit-graph'

const history = (...rows: string[]) => rows.map(row => { const [id, ...parents] = row.split(' '); return { id: id!, parents } })
/** Every line that leaves a row goes on in the next one, in the same column and to the same commit. */
const unbroken = (rows: GraphRow[]) => rows.every((row, index) => index === 0 ? !row.top.length : JSON.stringify(row.top) === JSON.stringify(rows[index - 1]!.bottom))

it('keeps a straight history in one column', () => {
  const rows = graphRows(history('c b', 'b a', 'a'))
  expect(rows.map(row => row.lane)).toEqual([0, 0, 0])
  expect(rows.map(row => row.out)).toEqual([[0], [0], []])
  expect(rows.at(-1)!.bottom).toEqual([])
  expect(graphWidth(rows)).toBe(1)
  expect(unbroken(rows)).toBe(true)
})

it('opens a column for a merged branch and closes it where the branch began', () => {
  const rows = graphRows(history('m b x', 'x a', 'b a', 'a'))
  // The merge goes on to its first parent below it, and to the merged branch beside it.
  expect(rows[0]).toMatchObject({ lane: 0, joins: [], out: [0, 1], bottom: ['b', 'x'] })
  expect(rows[1]).toMatchObject({ lane: 1, joins: [1], out: [1], bottom: ['b', 'a'] })
  // The other branch meets the same parent: it joins the line that already waits for it.
  expect(rows[2]).toMatchObject({ lane: 0, joins: [0], out: [1], bottom: [undefined, 'a'] })
  expect(rows[3]).toMatchObject({ lane: 1, joins: [1], out: [], bottom: [] })
  expect(graphWidth(rows)).toBe(2)
  expect(unbroken(rows)).toBe(true)
})

it('gives a freed column to the next branch, so that the graph stays narrow', () => {
  const rows = graphRows(history('one base', 'two base', 'base root', 'three root', 'root'))
  expect(rows.map(row => row.lane)).toEqual([0, 1, 0, 1, 0])
  expect(graphWidth(rows)).toBe(2)
  expect(unbroken(rows)).toBe(true)
})

it('leads no line to a parent that stands above its child', () => {
  const rows = graphRows(history('a', 'b a', 'c b'))
  expect(rows.map(row => row.out)).toEqual([[], [], []])
  expect(rows.at(-1)!.bottom).toEqual([])
})

it('waits for parents that are on a page not loaded yet', () => {
  const page = history('d c', 'c b')
  expect(graphRows(page).at(-1)!.bottom).toEqual(['b'])
  // With the next page the rows above stay as they were.
  expect(graphRows([...page, ...history('b a', 'a')]).slice(0, 2)).toEqual(graphRows(page))
})
