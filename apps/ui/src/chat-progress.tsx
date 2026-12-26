import { useEffect, useState } from 'react'
import type { ChatProgress, ChatState, ChatStep } from '@flow/shared'
import { Markdown } from './markdown'

// S8-07: a turn with tools may last long. Until its answer is there, the chat shows the text written so far and the step.

const steps: Record<string, string> = {
  screen: 'Ждёт, пока другая задача освободит экран', confirm_action: 'Составляет перечень для вас',
  browser_tabs: 'Смотрит вкладки браузера', browser_open: 'Открывает страницу', browser_read: 'Читает страницу', browser_click: 'Нажимает на странице',
  browser_type: 'Заполняет поле', browser_select: 'Выбирает на странице', browser_submit: 'Готовит форму к отправке', browser_wait: 'Ждёт страницу',
  browser_screenshot: 'Смотрит снимок страницы', browser_signin: 'Просит вас войти на сайт', browser_login: 'Входит на сайт',
}
const families: [string, string][] = [['memory_search', 'Ищет в памяти'], ['memory_', 'Готовит запись в память'], ['watch_', 'Работает с наблюдениями'],
  ['workflow_', 'Работает с процессами'], ['node_', 'Подбирает шаги процесса'], ['execution_', 'Смотрит прогоны процессов'],
  ['logs_', 'Ищет в журналах'], ['metrics_', 'Смотрит метрики'], ['traces_', 'Смотрит трассировки']]
/** What the agent does now, for the status line. The title of a step in a program is the agent's own words. */
export function stepText({ server, tool, title }: ChatStep) {
  if (server === 'cua_repl') return title ?? 'Работает с программой на компьютере'
  const external = /^ext_(.+?)__(.+)$/.exec(tool)
  if (external) return external[1] + ' · ' + external[2]
  return steps[tool] ?? families.find(([start]) => tool.startsWith(start))?.[1] ?? tool
}
/** A diagram is drawn once it is written to the end; until then it is a piece of code. */
export function unfinished(text: string) {
  const fences = [...text.matchAll(/^ {0,3}(?:```|~~~).*$/gm)]
  const last = fences.at(-1)
  return fences.length % 2 && last && /mermaid/i.test(last[0]) ? text.slice(0, last.index) + '```' + text.slice(last.index + last[0].length) : text
}

export function Progress({ state }: { state: ChatState }) {
  const { generation } = state
  const [now, set] = useState<ChatProgress | undefined>(state.progress)
  useEffect(() => window.flow?.on('chat.progress', ({ generation: of, ...next }) => { if (of === generation) set(next) }), [generation])
  return <>
    {now?.text && <article data-role="assistant" aria-busy><strong>Codex</strong><Markdown text={unfinished(now.text)} /></article>}
    <p className="waiting" role="status">{now?.step ? stepText(now.step) : 'Codex готовит ответ'}…</p>
  </>
}
