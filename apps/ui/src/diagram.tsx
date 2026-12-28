import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Button } from '@flow/design-system'
import { X, ZoomIn } from './icons'
import type { DrawReply, DrawRequest, Drawing } from './diagram-worker'

export type Drawn = Drawing | { error: string }
export const maxDiagram = 50_000
const patience = 10_000

// One worker draws every diagram. A drawing that hangs costs its worker, never the window.
let worker: Worker | undefined
let serial = 0
const waiting = new Map<number, { done: (result: Drawn) => void; timer: number }>()

function stop(error: string) {
  worker?.terminate()
  worker = undefined
  for (const { done, timer } of waiting.values()) { clearTimeout(timer); done({ error }) }
  waiting.clear()
}
function start() {
  const next = new Worker(new URL('./diagram-worker.ts', import.meta.url), { type: 'module' })
  next.onmessage = ({ data }: MessageEvent<DrawReply>) => {
    const { id, ...result } = data
    const request = waiting.get(id)
    if (!request) return
    waiting.delete(id)
    clearTimeout(request.timer)
    request.done(result)
  }
  next.onerror = () => stop('Рисование схем недоступно.')
  return next
}
export function draw(code: string, dark: boolean): Promise<Drawn> {
  if (code.length > maxDiagram) return Promise.resolve({ error: 'Схема слишком большая.' })
  return new Promise(done => {
    worker ??= start()
    const id = ++serial
    waiting.set(id, { done, timer: window.setTimeout(() => stop('Схема рисуется слишком долго.'), patience) })
    worker.postMessage({ id, code, dark } satisfies DrawRequest)
  })
}

/** An SVG inside an `<img>` runs no scripts, follows no links and loads nothing. */
export const picture = (svg: string) => 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)

function watchTheme(changed: () => void) {
  const observer = new MutationObserver(changed)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  return () => observer.disconnect()
}
const isDark = () => document.documentElement.dataset.theme === 'dark'

/** The first words of a diagram say what it is to someone who does not see it. */
export function diagramName(code: string) {
  const kind = /^\s*(?:---[\s\S]*?---\s*)?(?:%%.*\s*)*([a-zA-Z]+)/.exec(code)?.[1]?.toLowerCase() ?? ''
  const names: Record<string, string> = {
    graph: 'Блок-схема', flowchart: 'Блок-схема', sequencediagram: 'Диаграмма последовательности', classdiagram: 'Диаграмма классов',
    statediagram: 'Диаграмма состояний', erdiagram: 'Схема данных', gantt: 'Диаграмма Ганта', pie: 'Круговая диаграмма',
    mindmap: 'Карта мыслей', timeline: 'Лента событий', journey: 'Путь пользователя', gitgraph: 'Граф коммитов',
    quadrantchart: 'Квадрант', xychart: 'График', architecture: 'Архитектура', sankey: 'Диаграмма потоков', kanban: 'Доска задач',
  }
  return names[kind] ?? 'Схема'
}

export function Diagram({ code }: { code: string }) {
  const dark = useSyncExternalStore(watchTheme, isDark, () => false)
  const [drawn, setDrawn] = useState<Drawn>()
  const [source, showSource] = useState(false)
  const large = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    let active = true
    void draw(code, dark).then(result => { if (active) setDrawn(result) })
    return () => { active = false }
  }, [code, dark])
  const name = diagramName(code)
  const failed = drawn && 'error' in drawn
  return <figure className="diagram" data-state={failed ? 'failed' : drawn ? 'ready' : 'drawing'}>
    <figcaption>
      <span>{name}</span>
      {drawn && !failed && <Button variant="text" aria-expanded={source} onClick={() => showSource(value => !value)}>{source ? 'Скрыть код' : 'Код'}</Button>}
      {drawn && !failed && <Button variant="icon" aria-label="Увеличить схему" title="Увеличить" onClick={() => large.current?.showModal()}><ZoomIn size={20} /></Button>}
    </figcaption>
    {!drawn ? <p role="status">Рисуем схему…</p> : failed ? <p role="note">Схему нарисовать не удалось{drawn.error ? ': ' + drawn.error : '.'}</p> :
      <img src={picture(drawn.svg)} width={Math.ceil(drawn.width)} height={Math.ceil(drawn.height)} alt={name} />}
    {(source || failed) && <pre tabIndex={0} aria-label="Код схемы"><code>{code}</code></pre>}
    {drawn && !failed && <dialog ref={large} className="diagram-large" aria-label={name}>
      <Button variant="icon" aria-label="Закрыть" title="Закрыть" onClick={() => large.current?.close()}><X size={20} /></Button>
      <div tabIndex={0}><img src={picture(drawn.svg)} width={Math.ceil(drawn.width * 1.6)} height={Math.ceil(drawn.height * 1.6)} alt="" /></div>
    </dialog>}
  </figure>
}
