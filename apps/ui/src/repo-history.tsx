import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Button, Notice, SearchSelect } from '@flow/design-system'
import type { CommitLabel, CommitPage, GraphCommit } from '@flow/shared'
import { branchOption } from './repo-code'
import { graphRows, graphWidth, type GraphRow } from './commit-graph'
import { ChangedFiles } from './diff'
import { ArrowBack, Check, Code, Copy } from './icons'
import { copyText } from './markdown'
import { api, files, fullDate, problemText, useView, ViewProblem, When, type Repo, type ViewReason } from './repo-data'

// S8-12: the graph of commits, and one commit with what it changed. Its text is a stranger's and is shown as plain text.

type Log = Pick<CommitPage, 'commits' | 'more' | 'refs'>
/** The history from its start, longer by a page each time it is asked for; from the start again when a branch moved meanwhile. */
function useLog({ ref, serial }: Repo, from: string | undefined) {
  const [log, set] = useState<Log & { from?: string }>()
  const [reason, fail] = useState<ViewReason>()
  const [busy, setBusy] = useState(false)
  const asked = useRef(0)
  const current = log && log.from === from ? log : undefined
  async function read(skip: number, base?: Log): Promise<void> {
    const ticket = ++asked.current
    setBusy(true)
    const page = await Promise.resolve().then(() => api().repos.log({ ...ref, skip, ...from && { from } })).catch(() => ({ ok: false as const, reason: 'failed' as const }))
    if (ticket !== asked.current) return
    if (!page.ok && page.reason === 'replaced') return void setTimeout(() => { if (ticket === asked.current) void read(skip, base) }, 400)
    if (page.ok && base && page.value.refs !== base.refs) return read(0)
    setBusy(false)
    if (!page.ok) return fail(page.reason)
    fail(undefined)
    set(previous => !base && previous?.from === from && previous?.refs === page.value.refs ? previous :
      { ...page.value, from, commits: base ? [...base.commits, ...page.value.commits] : page.value.commits })
  }
  useEffect(() => { fail(undefined); void read(0); return () => { asked.current++ } }, [from, serial])
  return { log: current, reason, busy, more: () => { if (current && !busy) void read(current.commits.length, current) }, reload: () => void read(0) }
}

const step = 14, height = 36, columnsShown = 12
const x = (column: number) => column * step + step / 2 + 2
const bend = (from: number, to: number, top: number, bottom: number) => from === to ? `M${x(from)} ${top}V${bottom}` :
  `M${x(from)} ${top}C${x(from)} ${(top + bottom) / 2} ${x(to)} ${(top + bottom) / 2} ${x(to)} ${bottom}`
function Lanes({ row, columns, merge }: { row: GraphRow; columns: number; merge: boolean }) {
  const { lane, joins, out, top, bottom } = row
  return <svg className="lanes" width={columns * step + 4} height={height} aria-hidden="true">
    {top.map((next, column) => next !== undefined && bottom[column] === next && !joins.includes(column) && <path key={'t' + column} data-lane={column % 5} d={bend(column, column, 0, height)} />)}
    {joins.map(column => <path key={'j' + column} data-lane={column % 5} d={bend(column, lane, 0, height / 2)} />)}
    {out.map((column, index) => <path key={'o' + index} data-lane={column % 5} d={bend(lane, column, height / 2, height)} />)}
    <circle data-lane={lane % 5} data-merge={merge || undefined} cx={x(lane)} cy={height / 2} r={4.5} />
  </svg>
}

const labelWords: Record<CommitLabel['kind'], string> = { head: 'Папка сейчас здесь', local: 'Ветка', remote: 'Ветка на сервере', tag: 'Метка' }
function Labels({ labels, most }: { labels: readonly CommitLabel[]; most: number }) {
  return <>{labels.slice(0, most).map(label => <span key={label.kind + label.name} className="commit-label" data-kind={label.kind} data-current={label.current}
    title={labelWords[label.kind] + ' ' + label.name}>{label.name}</span>)}{labels.length > most && <span className="commit-label" title={labels.slice(most).map(label => label.name).join(', ')}>+{labels.length - most}</span>}</>
}

export function HistoryTab({ repo }: { repo: Repo }) {
  const { from, commit } = repo.at.history
  const known = repo.refs.value?.branches ?? []
  // The branch may have moved since it was chosen.
  const { log, reason, busy, more, reload } = useLog(repo, from && (known.find(branch => branch.name === from.name)?.commit ?? from.commit))
  const list = useRef<HTMLOListElement>(null)
  const rows = useMemo(() => graphRows(log?.commits ?? []), [log])
  const columns = Math.min(columnsShown, graphWidth(rows))
  const [last, touch] = useState<string>()
  const show = (id: string | undefined) => repo.go({ history: { from, commit: id } })
  const back = useRef(false)
  // Back from a commit, the keyboard goes on from its row.
  useEffect(() => {
    if (commit || !back.current) return
    back.current = false
    list.current?.querySelector<HTMLElement>('[tabindex="0"]')?.focus()
  }, [commit])
  function keys(event: KeyboardEvent) {
    const button = (event.target as HTMLElement).closest('li')
    const next = event.key === 'ArrowDown' ? button?.nextElementSibling : event.key === 'ArrowUp' ? button?.previousElementSibling : undefined
    if (!next) return
    event.preventDefault()
    const target = next.querySelector('button')
    target?.focus()
    touch(target?.dataset.commit)
  }
  const options = [{ value: 'all', label: 'Все ветки' }, ...known.map(branchOption),
    ...from && !known.some(branch => branch.name === from.name) ? [{ value: 'branch:' + from.name, label: from.name }] : []]
  const focused = log?.commits.some(item => item.id === last) ? last : log?.commits[0]?.id
  return <div className="repo-history">
    {/* The list stays in place under an open commit, with how far the person scrolled it. */}
    <div className="commit-list" hidden={!!commit}>
      <div className="repo-bar">
        <SearchSelect aria-label="Какую историю показать" value={from ? 'branch:' + from.name : 'all'} options={options} search="Найти ветку" empty="Такой ветки нет" onChange={value => {
          const branch = known.find(item => 'branch:' + item.name === value)
          repo.go({ history: branch ? { from: { commit: branch.commit, name: branch.name } } : {} })
        }} />
      </div>
      {reason && <ViewProblem view={{ reason, reload }} />}
      {!log && !reason && <p className="repos-quiet" role="status">Читаем историю…</p>}
      {log && !log.commits.length && <p className="repos-quiet">Коммитов пока нет.</p>}
      {log && log.commits.length > 0 && <ol aria-label="Коммиты" ref={list} onKeyDown={keys}>{log.commits.map((item, index) => <li key={item.id}>
        <button type="button" data-commit={item.id} tabIndex={item.id === focused ? 0 : -1} onClick={() => { touch(item.id); show(item.id) }}>
          <Lanes row={rows[index]!} columns={columns} merge={item.parents.length > 1} />
          <span className="commit-subject"><Labels labels={item.labels} most={3} /><span title={item.subject}>{item.subject || 'Без описания'}</span></span>
          <small className="commit-author">{item.author}</small><small><When date={item.date} /></small>
        </button>
      </li>)}</ol>}
      {log?.more && <Button variant="text" disabled={busy} onClick={more}>{busy ? 'Читаем…' : 'Показать ещё'}</Button>}
      {log && !log.more && log.commits.length >= 10_000 && <p className="repos-quiet">Показаны последние 10 000 коммитов. Более ранние найдите в своём Git.</p>}
    </div>
    {commit && <CommitView key={commit} repo={repo} id={commit} known={log?.commits.find(item => item.id === commit)} open={show} back={() => { back.current = true; touch(commit); show(undefined) }} />}
  </div>
}

function CommitView({ repo, id, known, open, back }: { repo: Repo; id: string; known?: GraphCommit; open: (id: string) => void; back: () => void }) {
  const { ref } = repo
  // A commit that is not on the loaded pages: the history that starts with it says who made it and when.
  const alone = useView(known ? undefined : id, () => api().repos.log({ ...ref, skip: 0, from: id }))
  const view = useView('files', () => api().repos.commitFiles({ ...ref, commit: id }))
  const commit = known ?? alone.value?.commits[0]
  const [copied, setCopied] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { heading.current?.focus() }, [])
  const subject = commit?.subject, body = view.value?.message.split('\n').slice(1).join('\n').trim()
  return <article className="commit-view" aria-label="Коммит">
    <Button variant="text" onClick={back}><ArrowBack size={20} />К истории</Button>
    <h3 ref={heading} tabIndex={-1}>{subject || view.value?.message.split('\n')[0] || (commit ? 'Без описания' : 'Коммит ' + id.slice(0, 8))}</h3>
    {commit && <p className="commit-about">{commit.author} · {fullDate(commit.date)}<Labels labels={commit.labels} most={20} /></p>}
    {body && <p className="commit-body">{body}</p>}
    <div className="repos-actions">
      <Button variant="text" onClick={() => { if (copyText(id)) { setCopied(true); setTimeout(() => setCopied(false), 1500) } }}>
        {copied ? <Check size={20} /> : <Copy size={20} />}{copied ? 'Скопировано' : <code>{id.slice(0, 8)}</code>}</Button>
      <Button variant="text" onClick={() => repo.go({ tab: 'code', code: { source: { kind: 'commit', id } } })}><Code size={20} />Код на этот момент</Button>
      {commit?.parents.map(parent => <Button key={parent} variant="text" aria-label={'Предыдущий коммит ' + parent.slice(0, 8)} onClick={() => open(parent)}>Предыдущий <code>{parent.slice(0, 8)}</code></Button>)}
    </div>
    <ViewProblem view={view} />
    {!view.value && !view.reason && <p className="repos-quiet" role="status">Читаем изменения…</p>}
    {view.value && (view.value.files.length ? <>
      <h4>{files(view.value.total)}{commit && commit.parents.length > 1 && <small>относительно первого предка</small>}</h4>
      <ChangedFiles label="Файлы коммита" files={view.value.files} read={path => api().repos.commitDiff({ ...ref, commit: id, path })} />
      {view.value.total > view.value.files.length && <p className="repos-quiet">Показаны первые {view.value.files.length} из {view.value.total}.</p>}
    </> : <p className="repos-quiet">Этот коммит не меняет файлов.</p>)}
    {alone.reason && !commit && <Notice kind="warning">{problemText(alone.reason)}</Notice>}
  </article>
}
