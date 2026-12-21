import { useEffect, useRef, useState } from 'react'
import { Button, ChoiceMenu } from '@flow/design-system'
import type { ChatRoute, ChatState, CodexModels, ContextUsage, RepositoryRegistry, SessionModel } from '@flow/shared'
import { ArrowDropDown, X } from './icons'

const effortNames: Record<string, string> = {
  none: 'Без рассуждения', minimal: 'Минимальное', low: 'Низкое', medium: 'Среднее', high: 'Высокое', xhigh: 'Очень высокое', max: 'Максимальное',
}
// Codex names new efforts with new models: an unknown one is shown as it is.
const effortName = (effort: string) => effortNames[effort] ?? effort

/** The choice after another model is taken: the effort stays when the new model has it. */
export function switchModel(models: CodexModels, id: string, effort?: string): SessionModel {
  const next = models.find(item => item.id === id)
  const kept = effort && next?.efforts.includes(effort) ? effort : next?.effort
  return { model: id, ...(kept && { effort: kept }) }
}
function tokens(count: number) {
  return count < 1000 ? String(count) : Math.round(count / 1000).toLocaleString('ru-RU') + ' тыс.'
}
export function usageText({ tokens: used, window }: ContextUsage) {
  return tokens(used) + (window ? ' из ' + tokens(window) : '') + ' токенов'
}
const share = ({ tokens: used, window }: ContextUsage) => window ? Math.min(100, Math.round(used / window * 100)) : undefined

export function useModels(signedIn: boolean, epoch?: number) {
  const [models, setModels] = useState<CodexModels>()
  useEffect(() => {
    if (!signedIn) return
    let active = true
    window.flow?.settings.models().then(next => { if (active) setModels(next) }, () => { if (active) setModels([]) })
    return () => { active = false }
  }, [signedIn, epoch])
  return models
}

export function ModelChoice({ choice, models, choose, disabled }: {
  choice?: SessionModel; models: CodexModels; choose: (next: SessionModel) => void; disabled: boolean
}) {
  const standard = models.find(item => item.isDefault) ?? models[0]
  if (!standard) return null
  const id = choice?.model ?? standard.id
  const current = models.find(item => item.id === id)
  // A thread keeps its own model, so the one Codex starts with is shown only until something is chosen.
  const effort = choice ? choice.effort : standard.effort
  const options = [...models.map(item => ({ value: item.id, label: item.name, note: item.isDefault ? 'По умолчанию' : undefined })),
    ...(current ? [] : [{ value: id, label: id, note: 'Больше недоступна' }])]
  return <ChoiceMenu label="Модель и усилие" className="model-choice" disabled={disabled} groups={[
    { label: 'Модель', value: id, options, onChange: next => { if (models.some(item => item.id === next)) choose(switchModel(models, next, effort)) } },
    ...(current?.efforts.length ? [{ label: 'Усилие рассуждения', value: effort,
      options: current.efforts.map(value => ({ value, label: effortName(value), note: value === current.effort ? 'По умолчанию' : undefined })),
      onChange: (next: string) => choose({ model: id, effort: next }) }] : []),
  ]}>
    <span>{current?.name ?? id}</span>{effort && <small>{effortName(effort).toLowerCase()}</small>}<ArrowDropDown size={20} aria-hidden />
  </ChoiceMenu>
}

export function ContextButton({ usage, open, toggle }: { usage?: ContextUsage; open: boolean; toggle: () => void }) {
  const part = usage && share(usage)
  const label = 'Контекст сессии' + (usage ? ': ' + usageText(usage) : '')
  return <Button variant="text" className="context-button" aria-label={label} title={label} aria-expanded={open} onClick={toggle}>
    <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden><circle cx="10" cy="10" r="7" pathLength="100" />
      {!!part && <circle cx="10" cy="10" r="7" pathLength="100" strokeDasharray={part + ' 100'} transform="rotate(-90 10 10)" />}</svg>
    {part === undefined ? 'Контекст' : part + ' %'}
  </Button>
}

const abilities: Record<ChatRoute['kind'], string> = {
  personal: 'Нет, только переписка',
  design: 'Процессы «Потока»: просмотр, черновики и проверки. Публикация — через «Входящие»',
  watch: 'Наблюдения «Потока». Изменения — через «Входящие»',
  question: 'Чтение файлов выбранного проекта',
  process: 'Сообщение запускает процесс, инструменты заданы в его шагах',
}
function useProject(route: ChatRoute | undefined, generation: number) {
  const project = route?.kind === 'question' ? route.project : undefined
  const id = project?.id
  const [registry, load] = useState<RepositoryRegistry>()
  useEffect(() => {
    if (!id) return
    let active = true
    window.flow?.repos.list({ generation }).then(next => { if (active) load(next) }, () => { if (active) load(undefined) })
    return () => { active = false }
  }, [id, generation])
  return registry?.projects.find(item => item.item.id === id && item.item.revision === project?.revision)?.item
}

/** What the session holds: how full the context is, where it works and what it may use. */
export function ContextPanel({ state, close }: { state: ChatState; close: () => void }) {
  const { context: usage, route } = state
  const project = useProject(route, state.generation)
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { heading.current?.focus() }, [])
  const part = usage && share(usage)
  const code = route?.kind === 'question'
  return <aside className="context-panel" aria-label="Контекст сессии" onKeyDown={event => { if (event.key === 'Escape') close() }}>
    <header><h2 ref={heading} tabIndex={-1}>Контекст</h2>
      <Button variant="icon" aria-label="Закрыть контекст" title="Закрыть контекст" onClick={close}><X size={20} /></Button></header>
    <div>
      <section aria-label="Заполнение контекста">
        {usage ? <>
          <p className="context-size"><strong>{tokens(usage.tokens)}</strong> {usage.window ? 'из ' + tokens(usage.window) + ' токенов' : 'токенов'}</p>
          {part !== undefined && <progress max={100} value={part} aria-label="Заполнение контекста">{part} %</progress>}
          <p>По последнему ответу Codex. Когда место заканчивается, Codex сам сжимает начало переписки.</p>
        </> : <p>Заполнение появится после первого ответа Codex.</p>}
      </section>
      <dl>
        <dt>Репозиторий</dt><dd>{!code ? 'Не подключён' : route.project ? route.project.id + ' · версия ' + route.project.revision : 'billing-api'}</dd>
        {code && <><dt>Ветка</dt><dd>{route.project ? project?.defaultBranch ?? 'Недоступна' : 'main'}</dd></>}
        <dt>Инструменты</dt><dd>{abilities[route?.kind ?? 'personal']}</dd>
        <dt>Память</dt><dd>{state.memoryEnabled ? 'Включена для этой сессии' : state.memoryAvailable ? 'Выключена для этой сессии' : 'Недоступна в этой сессии'}</dd>
      </dl>
    </div>
  </aside>
}
