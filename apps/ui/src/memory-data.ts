import { useCallback, useEffect, useState } from 'react'
import { runId, scopeName, type MemoryAreaRow, type MemoryAreas, type MemoryProblem, type MemoryRefusal, type MemoryScope, type MemorySource } from '@flow/shared'

const areaKinds: Record<MemoryScope['kind'], string> = {
  user: 'Предпочтения', people: 'Люди', topic: 'Дело', workflow: 'Процесс', agent: 'Роль', repo: 'Репозиторий', team: 'Команда',
}
/** «Дело «Почта»», «Роль «Разработчик»». An area that is not in the list is called by its key. */
export function areaName(scope: MemoryScope, areas: readonly MemoryAreaRow[] = []) {
  if (!('key' in scope)) return areaKinds[scope.kind]
  const title = areas.find(row => scopeName(row.scope) === scopeName(scope))?.title ?? scope.key
  return areaKinds[scope.kind] + ' «' + title + '»'
}

/** Where a note comes from, with a link while there is something to open. */
export function sourceOf({ kind, id, session, seq, step }: MemorySource): { label: string; href?: string } {
  if (kind === 'chat' && session) return { label: 'из чата', href: '#/overview?session=' + session }
  if (kind === 'chat' && id === 'manual') return { label: 'написали вы' }
  // Notes of earlier versions: a line of Codex memory, a message of a removed channel.
  if (kind === 'chat' && id === 'personal') return { label: 'из памяти Codex' }
  if (kind === 'message') return { label: 'из переписки' }
  if (kind === 'file') return { label: 'из файла' }
  if (kind === 'cleanup') return { label: 'после уборки' }
  if (kind === 'inbox') return { label: 'из «Входящих»' }
  const label = kind === 'mail' ? 'из почты' : kind === 'log' ? 'из журнала' : kind === 'chat' ? 'из сообщения процессу' : 'из прогона'
  if (!runId.safeParse(id).success) return { label }
  return { label, href: seq && session ? '#/logs?session=' + session + '&seq=' + seq : '#/processes?run=' + id + (step ? '&step=' + step : '') }
}

export const refusals: Record<MemoryRefusal, string> = {
  text: 'Заметка и название дела не могут быть пустыми или содержать пароль.',
  long: 'В заметке больше 1200 знаков. Сократите её или разделите на несколько.',
  secret: 'Похоже, здесь пароль или ключ. Уберите его: «Поток» такое не хранит.',
  duplicate: 'Такая заметка здесь уже есть.',
  area: 'Этого раздела памяти больше нет. Выберите другой.',
  changed: 'Файл с этой заметкой изменился. Сверьте текст и сохраните ещё раз.',
  full: 'Здесь уже слишком много заметок. Забудьте лишние или выберите другой раздел.',
  file: 'Файл памяти повреждён, записать в него нельзя. Откройте папку памяти и исправьте его.',
}
/** What the person selected in this text, or nothing. */
export function selectedIn(element?: Element | null) {
  const selection = getSelection()
  return selection && element?.contains(selection.anchorNode) ? selection.toString().trim() : ''
}
export const failure = 'Не удалось сохранить. Повторите попытку.'

const problems: Record<MemoryProblem['reason'], string> = {
  name: 'такое имя файла не подходит', area: 'в заголовке указан другой раздел', text: 'это не похоже на заметку',
  duplicate: 'у двух заметок одна метка', secret: 'похоже на пароль или ключ', size: 'файл больше 1 МБ', unreadable: 'файл не читается',
}
export const problemText = ({ file, line, reason }: MemoryProblem) => file + (line ? ', строка ' + line : '') + ': ' + problems[reason]

export const shortDate = (value: string) => {
  const date = new Date(value)
  return date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', ...(date.getFullYear() !== new Date().getFullYear() && { year: 'numeric' }) })
}
/** The day a note is kept until, as its file says it. */
export const lastDay = (value: string) => shortDate(value.slice(0, 10) + 'T12:00:00')

export type ReadyAreas = Extract<MemoryAreas, { state: 'ready' }>
/** Everything a note may belong to, fresh after every change, also of a file edited in another program. */
export function useMemoryAreas(generation?: number) {
  const [data, set] = useState<{ generation: number; areas?: MemoryAreas }>()
  const [attempt, again] = useState(0)
  useEffect(() => {
    const api = window.flow
    if (!api || generation === undefined) return
    let serial = 0
    function refresh() {
      const request = ++serial
      void api!.memory.areas({ generation: generation! }).then(areas => { if (request === serial) set({ generation: generation!, areas }) },
        () => { if (request === serial) set({ generation: generation! }) })
    }
    const stops = [api.on('memory.changed', refresh), api.on('settings.accessChanged', refresh)]
    refresh()
    return () => { serial++; stops.forEach(stop => stop()) }
  }, [generation, attempt])
  const current = data && data.generation === generation ? data : undefined
  return { areas: current?.areas, failed: !!current && !current.areas, retry: useCallback(() => again(value => value + 1), []) }
}
