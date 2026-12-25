import { useEffect, useRef, useState } from 'react'
import { Button, Chip, Option, Select } from '@flow/design-system'
import type { Material, RequestResult, TeamAction, TeamView } from '@flow/shared'
import { useOwnerGeneration } from './owner'

const types = { profile: 'Профиль', skill: 'Скилл', workflow: 'Процесс', server: 'MCP-сервер' }
const labels = { pending: 'Требуется решение', approved: 'Подтверждён', rejected: 'Версия отклонена', revoked: 'Доступ отозван' }
const changeTypes = { added: 'Добавлен', removed: 'Удалён', changed: 'Изменён' }
export const originNames = { 'built-in': 'Встроенный', user: 'Ваш файл', team: 'Набор команды', repo: 'Проект' }
export function useProjectFilter(generation: number) {
  const [projects, update] = useState<string[]>([])
  const [project, set] = useState('')
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let serial = 0
    const load = () => {
      const request = ++serial
      void api.repos.list({ generation }).then(data => {
        if (request === serial) update(data.projects.filter(row => row.availability === 'available').map(row => row.item.id))
      }, () => { if (request === serial) update([]) })
    }
    const stop = api.on('settings.accessChanged', load)
    load()
    return () => { serial++; stop() }
  }, [generation])
  const selected = projects.includes(project) ? project : undefined
  return { project: selected, control: projects.length > 0 && <label className="preference-row">
    <span>Контекст проекта<small>Для проекта нужна проверенная рабочая копия.</small></span>
    <Select aria-label="Контекст проекта" value={selected ?? ''} onChange={next => set(next)}>
      <Option value="">Общие настройки</Option>
      {projects.map(item => <Option key={item} value={item}>{item}</Option>)}
    </Select>
  </label> }
}
function Catalog({ generation, project }: { generation: number; project?: string }) {
  const [data, set] = useState<RequestResult<'packages.list'>>()
  const [busy, wait] = useState(false)
  const [error, fail] = useState('')
  const [request, refresh] = useState(0)
  const serial = useRef(0)
  useEffect(() => {
    const api = window.flow
    if (!api) return
    const load = () => {
      const ticket = ++serial.current
      void api.packages.list({ generation, project }).then(next => {
        if (ticket === serial.current) set(next)
      }, () => {
        if (ticket === serial.current) { set(undefined); fail('Не удалось прочитать источники. Проверьте рабочую копию.') }
      })
    }
    const stop = api.on('config.changed', load)
    load()
    return () => { stop(); serial.current++ }
  }, [generation, project, request])

  async function act(task: () => Promise<unknown>) {
    if (busy) return
    fail(''); wait(true)
    try { await task() }
    catch { fail('Источник изменился или черновик уже существует. Проверьте версию и список процессов.') }
    finally { wait(false); refresh(n => n + 1) }
  }
  function decide({ name, revision, digest }: TeamView, decision: TeamAction['decision']) {
    void act(() => window.flow!.packages.decide({ generation, name, revision, digest, decision }))
  }
  function stage(item: Material) { void act(() => window.flow!.packages.draft({ generation, project, item })) }
  return <div className="repository-list">
    <p>Положите локальный набор в <code>packages/</code>. Подтверждение сохраняет его версию. Процессы появятся
      как черновики, а серверы потребуют отдельного разрешения в <a href="#/extensions/connections">подключениях</a>.</p>
    {error && <p role="alert">{error} <Button onClick={() => { fail(''); refresh(n => n + 1) }}>Обновить</Button></p>}
    {!data?.teams.length && <p className="preference-caption">Наборов пока нет.</p>}
    {data?.errors.map((issue, i) => <p key={i} role="alert"><code>{issue.path}</code> · {issue.message}</p>)}
    {data?.teams.map(team => <article key={team.name} aria-label={'Набор ' + team.name} className="preference-note">
      <div className="preference-actions"><h3>{team.name}</h3><Chip>{team.damaged ? 'Ошибка проверки' : labels[team.state]}</Chip></div>
      <p>На диске · <code>{team.digest.slice(0, 12)}</code> · В работе · <code>{team.active?.slice(0, 12) ?? 'Нет'}</code></p>
      {team.differences.length > 0 && <ul className="settings-files">
        {team.differences.map(item => <li key={item.path}><code>{item.path}</code><span>{changeTypes[item.change]}</span></li>)}
      </ul>}
      <details><summary>Состав набора · {team.items.length}</summary>
        {team.items.map(row => <p key={row.path}>{types[row.kind]} · <code>{row.path}</code> · {row.digest.slice(0, 12)}</p>)}
      </details>
      <div className="preference-actions">
        {!team.damaged && team.active !== team.digest && <Button variant="primary" disabled={busy} onClick={() => decide(team, 'approve')}>
          {team.active ? 'Принять обновление' : 'Подтвердить набор'}</Button>}
        {!team.damaged && team.state === 'pending' && <Button disabled={busy} onClick={() => decide(team, 'reject')}>Отклонить версию</Button>}
        {team.previous && <Button disabled={busy} onClick={() => decide(team, 'rollback')}>Вернуть {team.previous.slice(0, 12)}</Button>}
        {team.active && <Button variant="text" disabled={busy} onClick={() => decide(team, 'revoke')}>Отключить набор</Button>}
      </div>
    </article>)}
    <h3>Выбранные источники</h3>
    <p className="preference-caption">Приоритет от высшего к низшему — проект, ваши файлы, наборы команды, встроенные значения. Права проверяются отдельно.</p>
    <ul className="settings-files">
      {data?.selected.map(row => <li key={row.path}>
        <code>{row.path}</code><span>{types[row.kind]} · {originNames[row.origin.kind]}</span>
        {row.kind === 'workflow' && ['team', 'repo'].includes(row.origin.kind) &&
          <Button disabled={busy} onClick={() => stage(row)}>Создать черновик</Button>}
      </li>)}
    </ul>
  </div>
}
function Panel({ generation }: { generation: number }) {
  const { project, control } = useProjectFilter(generation)
  return <>{control}<Catalog key={project} generation={generation} project={project} /></>
}
export function TeamSettings() {
  const generation = useOwnerGeneration()
  return generation !== undefined ? <Panel key={generation} generation={generation} /> : <p>Для проверки наборов нужен локальный профиль.</p>
}
