import { useEffect, useState } from 'react'
import { Button, ChoiceMenu } from '@flow/design-system'
import type { ChatRoute, ChatState, CodexModels, ContextUsage, RepositoryRegistry, SessionModel } from '@flow/shared'
import { ArrowDropDown } from './icons'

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
  personal: 'Память, процессы, наблюдения, браузер, подключённые серверы MCP и программы на этом Mac',
  mcp: 'Подключённые серверы MCP',
  design: 'Процессы «Потока»: просмотр, черновики и проверки. Публикация — через «Входящие»',
  watch: 'Наблюдения «Потока». Изменения — через «Входящие»',
  question: 'Чтение файлов выбранного проекта',
  process: 'Сообщение запускает процесс, инструменты заданы в его шагах',
  branch: 'Чтение и правка файлов рабочей копии ветки, команды без сети. Коммит и отправка — ваши',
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
export function ContextView({ state, tools }: { state: ChatState; /** The chat has tools: it is the live one, with an owner. */ tools: boolean }) {
  const { context: usage, route } = state
  const project = useProject(route, state.generation)
  const part = usage && share(usage)
  const code = route?.kind === 'question'
  return <div className="context-view">
      <section aria-label="Заполнение контекста">
        {usage ? <>
          <p className="context-size"><strong>{tokens(usage.tokens)}</strong> {usage.window ? 'из ' + tokens(usage.window) + ' токенов' : 'токенов'}</p>
          {part !== undefined && <progress max={100} value={part} aria-label="Заполнение контекста">{part} %</progress>}
          <p>По последнему ответу Codex. Когда место заканчивается, Codex сам сжимает начало переписки.</p>
        </> : <p>Заполнение появится после первого ответа Codex.</p>}
      </section>
      <dl>
        {route?.kind === 'branch' ? <>
          <dt>Репозиторий</dt><dd>{route.repository}</dd>
          <dt>Ветка</dt><dd>{route.name} · рабочая копия «Потока»</dd>
        </> : <>
          <dt>Репозиторий</dt><dd>{!code ? 'Не подключён' : route.project ? route.project.id + ' · версия ' + route.project.revision : 'billing-api'}</dd>
          {code && <><dt>Ветка</dt><dd>{route.project ? project?.defaultBranch ?? 'Недоступна' : 'main'}</dd></>}
        </>}
        <dt>Инструменты</dt><dd>{(route?.kind ?? 'personal') === 'personal' && !tools ? 'Нет, только переписка' : abilities[route?.kind ?? 'personal']}</dd>
        <dt>Память</dt><dd>{state.memoryEnabled ? 'Включена для этой сессии' : state.external ? 'Выключена: в сессии есть данные с сайтов, серверов или из программ' :
          state.memoryAvailable ? 'Выключена для этой сессии' : 'Недоступна в этой сессии'}</dd>
      </dl>
  </div>
}
