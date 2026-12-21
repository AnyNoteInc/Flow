import { useEffect, useState } from 'react'
import { Field } from '@flow/design-system'
import {
  companyWatchEvents, companyWatchable, gitlabBranchObject, pollableConnection, typedReference, watchCondition, watchSource, watchedProjects,
  type PollableConnection, type WatchCondition, type WatchInput,
} from '@flow/shared'
import { watchSources } from './watch-data'

// S6-17.3e3: a watch over an object of the company systems. The scenarios of the test profile stay in watch-form.
type Choice = { id: string; label: string; event: WatchCondition['event']; value?: string; ask?: string; hint?: string; field?: true }
const choices: Choice[] = [
  { id: 'status', label: 'Задача перешла в статус', event: 'issue.status', ask: 'Статус', hint: 'Как в Jira, например «Готово»' },
  { id: 'assignee', label: 'Сменился исполнитель', event: 'issue.assignee', ask: 'Исполнитель', hint: 'Логин или ключ пользователя Jira' },
  { id: 'field', label: 'Поле получило значение', event: 'issue.field', ask: 'Значение', field: true },
  { id: 'comment', label: 'Новый комментарий к задаче', event: 'issue.comment' },
  { id: 'reply', label: 'Новый комментарий в MR', event: 'mr.comment' },
  { id: 'approved', label: 'MR одобрен', event: 'mr.review', value: 'approved' },
  { id: 'changes', label: 'В MR попросили правки', event: 'mr.review', value: 'changesRequested' },
  { id: 'merged', label: 'MR влит', event: 'mr.review', value: 'merged' },
  { id: 'failed', label: 'Сборка завершилась ошибкой', event: 'pipeline.status', value: 'failed' },
  { id: 'passed', label: 'Сборка прошла', event: 'pipeline.status', value: 'success' },
]
export function conditionLabel({ event, value, field }: WatchCondition) {
  const choice = choices.find(item => item.event === event && (!item.value || item.value === value))
  if (!choice) return 'Изменение объекта'
  if (choice.field) return 'Поле ' + field + ' → ' + value
  return choice.label + (choice.ask && value ? ' · ' + value : '')
}
export type CompanyTarget = Pick<WatchInput, 'source' | 'project' | 'target' | 'condition'>
export type CompanyDraft = { source: string; project: string; object: string; choice: string; value: string; field: string }

export function useWatchConnections(live: boolean) {
  const [items, set] = useState<PollableConnection[]>()
  useEffect(() => {
    if (!live) return
    let active = true
    window.flow?.company.connections.list().then(views => {
      if (active) set(views.map(view => pollableConnection.safeParse(view.connection)).flatMap(result => result.success && companyWatchEvents[result.data.kind].length ? [result.data] : []))
    }, () => { if (active) set([]) })
    return () => { active = false }
  }, [live])
  return items
}

/** The object as events name it: PAY-12, mr-17 or branch-release-2. */
function objectName(source: string, text: string, choice?: Choice) {
  const value = text.trim()
  if (source === 'jira') return value.toUpperCase()
  const request = /^!?([1-9][0-9]{0,9})$/.exec(value)?.[1]
  if (request) return 'mr-' + request
  return choice?.event === 'pipeline.status' && value ? gitlabBranchObject(value) : ''
}
export function companyTarget(draft: CompanyDraft, connections: readonly PollableConnection[]): CompanyTarget | undefined {
  const choice = choices.find(item => item.id === draft.choice)
  if (!choice) return undefined
  const value = choice.value ?? (choice.ask ? typedReference(draft.value) : undefined)
  const field = choice.field && typedReference(draft.field)
  const condition = watchCondition.safeParse({ event: choice.event, ...(value && { value }), ...(field && { field }) })
  if (!condition.success) return undefined
  const target = { source: watchSource(choice.event), project: draft.project, target: objectName(draft.source, draft.object, choice), condition: condition.data }
  return target.source === draft.source && companyWatchable(connections, target) ? target : undefined
}
export function draftOf(item: CompanyTarget | undefined, connections: readonly PollableConnection[]): CompanyDraft {
  if (!item) {
    const first = connections[0]
    const source = first?.kind ?? 'jira'
    return { source, project: first ? watchedProjects(first)[0]!.project : '', object: '', value: '', field: '',
      choice: choices.find(entry => watchSource(entry.event) === source)?.id ?? '' }
  }
  const { event, value, field } = item.condition
  return { source: item.source, project: item.project, object: item.target.replace(/^mr-/, ''), value: value ?? '', field: field ?? '',
    choice: choices.find(entry => entry.event === event && (!entry.value || entry.value === value))?.id ?? '' }
}

export function CompanyWatchFields({ connections, draft, change, locked }: {
  connections: readonly PollableConnection[]; draft: CompanyDraft; change: (draft: CompanyDraft) => void; locked: boolean
}) {
  const connection = connections.find(item => item.kind === draft.source)
  const choice = choices.find(item => item.id === draft.choice)
  const pipeline = choice?.event === 'pipeline.status'
  const fields = choices.filter(item => watchSource(item.event) === draft.source)
  return <>
    <div className="watch-pair">
      <label>Источник<select className="flow-field" value={draft.source} disabled={locked}
        onChange={e => change({ ...draftOf(undefined, connections.filter(item => item.kind === e.target.value)) })}>
        {connections.map(item => <option key={item.kind} value={item.kind}>{watchSources[item.kind]}</option>)}
      </select></label>
      <label>Проект<select className="flow-field" value={draft.project} disabled={locked} onChange={e => change({ ...draft, project: e.target.value })}>
        {connection && watchedProjects(connection).map(({ project, title }) => <option key={project} value={project}>{title}</option>)}
      </select></label>
    </div>
    <label>Условие<select className="flow-field" value={draft.choice} onChange={e => change({ ...draft, choice: e.target.value, value: '', field: '' })}>
      {fields.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
    </select></label>
    <label>{draft.source === 'jira' ? 'Ключ задачи' : pipeline ? 'Номер MR или ветка' : 'Номер MR'}
      <Field value={draft.object} required disabled={locked} maxLength={80} placeholder={draft.source === 'jira' ? 'PAY-12' : pipeline ? '17 или main' : '17'}
        onChange={e => change({ ...draft, object: e.target.value })} /></label>
    {pipeline && <small>Сборки MR видны по номеру, если в проекте включены конвейеры merge request. Иначе укажите ветку.</small>}
    {choice?.field && <label>Поле<Field value={draft.field} required maxLength={80} placeholder="priority"
      onChange={e => change({ ...draft, field: e.target.value })} /></label>}
    {choice?.ask && <label>{choice.ask}<Field value={draft.value} required maxLength={80} placeholder={choice.hint}
      onChange={e => change({ ...draft, value: e.target.value })} /></label>}
  </>
}
