type Commit = { id: string; parents: readonly string[] }
/** `top` and `bottom`: the commit each column waits for above and below the row; `joins` run into the dot at `lane`, `out` leave it. */
export interface GraphRow { lane: number; joins: number[]; out: number[]; top: (string | undefined)[]; bottom: (string | undefined)[] }

/** S8-12: rows of the graph for commits listed children first. A column keeps its place until its line ends. */
export function graphRows(commits: readonly Commit[]): GraphRow[] {
  const open: (string | undefined)[] = []
  const past = new Set<string>()
  const free = () => { const at = open.indexOf(undefined); return at < 0 ? open.length : at }
  return commits.map(({ id, parents }) => {
    const top = [...open]
    const joins = open.flatMap((next, column) => next === id ? [column] : [])
    const lane = joins[0] ?? free()
    for (const column of joins) open[column] = undefined
    past.add(id)
    // In a history git had no time to sort a parent may stand above its child: no line leads there.
    const out = parents.filter(parent => !past.has(parent)).map((parent, index) => {
      const waiting = open.indexOf(parent)
      const column = waiting >= 0 ? waiting : index === 0 ? lane : free()
      open[column] = parent
      return column
    })
    while (open.length && open.at(-1) === undefined) open.pop()
    return { lane, joins, out, top, bottom: [...open] }
  })
}
/** How many columns the rows take. */
export const graphWidth = (rows: readonly GraphRow[]) => rows.reduce((most, row) => Math.max(most, row.lane + 1, row.top.length, row.bottom.length), 0)
