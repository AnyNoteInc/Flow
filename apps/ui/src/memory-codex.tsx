import { useEffect, useRef, useState } from 'react'
import { Button, Empty, ListDetail, Notice } from '@flow/design-system'
import type { CodexFileText, CodexFiles, CodexHits, CodexStore } from '@flow/shared'
import { Markdown } from './markdown'
import { selectedIn, shortDate } from './memory-data'

const stores: Record<CodexStore, string> = { chat: 'Чаты', processes: 'Процессы' }
const closed: Record<CodexStore, Record<'signedOut' | 'otherAccount' | 'unavailable', string>> = {
  chat: {
    signedOut: 'Память чатов откроется после входа через ChatGPT.', unavailable: 'Память чатов сейчас недоступна.',
    otherAccount: 'Память чатов накоплена под другим аккаунтом ChatGPT.',
  },
  processes: {
    signedOut: 'Чтобы читать память процессов, войдите для них в ChatGPT в настройках памяти.', unavailable: 'Память процессов сейчас недоступна.',
    otherAccount: 'Память процессов накоплена под другим аккаунтом ChatGPT.',
  },
}
const reasons: Record<Extract<CodexFileText, { ok: false }>['reason'], string> = {
  closed: 'Эта память сейчас закрыта.', gone: 'Codex уже удалил или переименовал этот файл.', unreadable: 'Файл не читается. Повторите через минуту: возможно, Codex его записывает.',
}
/** The folder of a memory version says nothing to a person; the rest of the name does. */
const shown = (path: string) => path.replace(/^memories(_v\d+)?\//, '')
export const codexAddress = (store: CodexStore, path: string, words?: string) => '#/memory?' + new URLSearchParams({ kind: 'codex', store, file: path, ...(words && { find: words }) })

/** A failed read closes only the part of the screen it is about. */
function useCodex<T>(read: () => Promise<T>, inputs: string) {
  const [data, set] = useState<{ inputs: string; value?: T }>()
  const latest = useRef(read)
  latest.current = read
  useEffect(() => {
    let current = true
    latest.current().then(value => { if (current) set({ inputs, value }) }, () => { if (current) set({ inputs }) })
    return () => { current = false }
  }, [inputs])
  return data?.inputs === inputs ? { value: data.value, failed: !data.value } : { value: undefined, failed: false }
}

const letters = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
function CodexFile({ generation, store, path, find, keep }: {
  generation: number; store: CodexStore; path: string; /** A found piece of the text to begin with. */ find?: string; keep: (text: string) => void
}) {
  const { value, failed } = useCodex(() => window.flow!.memory.codex.read({ generation, store, path }), [generation, store, path].join('\n'))
  const body = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const words = letters(find ?? '')
    if (!words || !value?.ok) return
    // The deepest block that holds the words: a list holds what its items do.
    const block = [...body.current!.querySelectorAll('p, li, h3, h4, h5, h6, td, pre')].findLast(item => letters(item.textContent).includes(words))
    block?.scrollIntoView({ block: 'center' })
  }, [find, value])
  if (failed || (value && !value.ok)) return <Notice kind="error">{value && !value.ok ? reasons[value.reason] : reasons.unreadable}</Notice>
  if (!value?.ok) return <p role="status">Открываем файл…</p>
  return <>
    <header className="codex-file">
      <div><h2>{shown(path)}</h2><small>Codex ведёт этот файл сам.</small></div>
      <Button variant="tonal" onClick={() => keep(selectedIn(body.current))}>Взять в заметки</Button>
    </header>
    <div ref={body}><Markdown text={value.text} /></div>
  </>
}

/** S8-09: what Codex remembered by itself. The files are only read. */
export function CodexMemory({ generation, store, file, find, keep }: {
  generation: number; store: string | null; file: string | null; find?: string; keep: (text: string) => void
}) {
  const { value, failed } = useCodex<CodexFiles>(() => window.flow!.memory.codex.files({ generation }), String(generation))
  if (failed) return <Notice kind="error">Не удалось прочитать память Codex. Откройте раздел ещё раз.</Notice>
  if (!value) return <p role="status">Читаем память Codex…</p>
  const files = value.stores.flatMap(item => item.files.map(row => ({ ...row, store: item.store })))
  const chosen = files.find(row => row.store === store && row.path === file) ?? (file ? undefined : files[0])
  const both = new Set(files.map(row => row.store)).size > 1
  return <>
    {value.stores.map(item => item.state !== 'ready' && <Notice key={item.store}>{closed[item.store][item.state]}</Notice>)}
    {!files.length ? <Empty action={<a href="#/settings?group=memory">Настройки памяти</a>}>Codex пока ничего не запомнил. Он делает это сам, после завершённых разговоров.</Empty> :
      <ListDetail label="Файлы Codex" selected={chosen && chosen.store + ':' + chosen.path} onSelect={id => {
        const row = files.find(item => item.store + ':' + item.path === id)!
        location.hash = codexAddress(row.store, row.path)
      }} items={files.map(row => ({ id: row.store + ':' + row.path, label: shown(row.path), note: (both ? stores[row.store] + ' · ' : '') + shortDate(row.changedAt) }))}>
        {chosen ? <CodexFile key={chosen.store + chosen.path} generation={generation} store={chosen.store} path={chosen.path} find={find} keep={keep} /> :
          <Notice kind="warning">{reasons.gone}</Notice>}
      </ListDetail>}
  </>
}

/** The lines of those files that fit the search, under the notes. */
export function CodexFound({ generation, text, only }: { generation: number; text: string; /** Nothing else is searched. */ only: boolean }) {
  const { value } = useCodex<CodexHits>(() => window.flow!.memory.codex.search({ generation, text }), generation + '\n' + text)
  if (!value?.length) return only && value ? <Empty>В памяти Codex этого нет.</Empty> : null
  return <section className="codex-found" aria-label="Нашлось в памяти Codex">
    {!only && <h2>Память Codex</h2>}
    {value.map(hit => <a key={hit.store + hit.path + hit.line} href={codexAddress(hit.store, hit.path, hit.fragment)}>
      <span>{hit.fragment}</span><small>{shown(hit.path)} · {stores[hit.store]}</small></a>)}
  </section>
}
