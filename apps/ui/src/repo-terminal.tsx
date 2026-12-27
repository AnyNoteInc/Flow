import { useCallback, useEffect, useState } from 'react'
import { Button, Empty, Notice, Option, Select } from '@flow/design-system'
import type { BranchTerminal, CommandKind, TerminalInfo } from '@flow/shared'
import { Play } from './icons'
import { api, type Repo } from './repo-data'
import { commandNames } from './repo-options'
import { TerminalScreen, TerminalTabs } from './terminal'

const refused: Record<Extract<BranchTerminal, { ok: false }>['reason'], string> = {
  limit: 'Открыто четыре терминала. Закройте один, чтобы открыть новый.',
  missing: 'Копии ветки нет на месте. Обновите сведения.',
  changed: 'Файл .git в копии ветки изменён: открыть в ней терминал небезопасно. Удалите копию и создайте новую.',
  command: 'Такая команда не сохранена. Задайте её в «Параметрах».',
  failed: 'Не удалось открыть терминал. Попробуйте ещё раз.',
}

/** S8-12: the person's shells in Flow's copies of branches. They go on while another tab, section or chat is open. */
export function TerminalTab({ repo }: { repo: Repo }) {
  const { generation, branches: { data } } = repo
  const copies = data?.branches.filter(copy => copy.state === 'ready') ?? []
  const copy = copies.find(item => item.id === repo.at.copy) ?? copies[0]
  const [list, setList] = useState<TerminalInfo[]>()
  const [active, setActive] = useState<string>()
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  // Terminals of other repositories count towards the limit: they show once it is in the way.
  const [all, showAll] = useState(false)
  useEffect(() => {
    let live = true
    Promise.resolve().then(() => api().repos.terminals({ generation })).then(next => { if (live) setList(next) }, () => { if (live) { setList([]); setError(refused.failed) } })
    const stop = window.flow?.on('terminal.exit', ({ id, code }) => setList(items => items?.map(item => item.id === id ? { ...item, ended: { code } } : item)))
    return () => { live = false; stop?.() }
  }, [generation])
  const attach = useCallback((id: string) => api().repos.attachTerminal({ generation, id }), [generation])
  const mine = list?.filter(item => all || copies.some(other => other.id === item.copy)) ?? []
  const shown = mine.find(item => item.id === active) ?? mine.filter(item => item.copy === copy?.id).at(-1) ?? mine.at(-1)
  async function start(run?: CommandKind) {
    if (!copy) return
    setBusy(true)
    setError(undefined)
    try {
      // The same command again takes the place of the one that has ended.
      const old = run && list?.find(item => item.ended && item.copy === copy.id && item.run === run)
      if (old) await close(old.id)
      const answer = await api().repos.openTerminal({ ...repo.ref, branch: copy.id, size: { cols: 80, rows: 24 }, ...run && { run } })
      if (answer.ok) { setList(items => [...items ?? [], answer.terminal]); setActive(answer.terminal.id) } else {
        setList(await api().repos.terminals({ generation }))
        if (answer.reason === 'limit') showAll(true)
        setError(refused[answer.reason])
      }
    } catch { setError(refused.failed) } finally { setBusy(false) }
  }
  async function close(id: string) {
    await api().terminal.close({ id }).catch(() => {})
    setList(items => items?.filter(item => item.id !== id))
    setError(undefined)
  }
  if (!data || !list) return <p className="repos-quiet" role="status">Читаем терминалы…</p>
  if (!copy) return <Empty action={<Button variant="tonal" onClick={() => repo.work({})}>Выбрать ветку</Button>}>
    Терминал открывается в копии ветки внутри «Потока», чтобы ваша папка осталась как есть.</Empty>
  // The copy is named only where there is more than one to tell apart.
  const many = new Set(mine.map(item => item.copy)).size > 1
  const nameOf = (item: TerminalInfo) => [(many || !item.run) && item.title, item.run && commandNames[item.run]].filter(Boolean).join(' · ')
  const saved = (['setup', 'build', 'test'] as const).filter(kind => data.commands[kind] !== null)
  return <div className="repo-terminal">
    <div className="repo-bar">
      <Select aria-label="Ветка терминала" value={copy.id} onChange={id => { setActive(undefined); repo.go({ copy: id }) }}>
        {copies.map(item => <Option key={item.id} value={item.id}>{item.name}</Option>)}</Select>
      {saved.map(kind => <Button key={kind} variant="tonal" disabled={busy} title={data.commands[kind]!} onClick={() => void start(kind)}><Play size={20} />{commandNames[kind]}</Button>)}
      {saved.length < 3 && <Button variant="text" onClick={() => repo.go({ tab: 'options' })}>{saved.length ? 'Другие команды' : 'Задать команды сборки'}</Button>}
    </div>
    {error && <Notice kind="warning">{error}</Notice>}
    {mine.length > 0 ? <div className="terminals">
      <TerminalTabs list={mine} active={shown?.id} choose={setActive} close={id => void close(id)} name={nameOf}
        add={<Button variant="text" disabled={busy} onClick={() => void start()}>Новый терминал</Button>} />
      {shown && <TerminalScreen key={shown.id} info={shown} attach={attach} />}
    </div> : <Empty action={<Button variant="tonal" disabled={busy} onClick={() => void start()}>Открыть терминал</Button>}>
      Команды выполняются с вашими правами. Если в копии работал агент, посмотрите сначала её изменения: запущенный файл получит те же права.</Empty>}
  </div>
}
