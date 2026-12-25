import { useEffect, useState } from 'react'
import { Button, Chip, Field, Option, Select } from '@flow/design-system'
import { agentRoles, knownRunner, ownRunner, repositoryConfig, repositoryRunners, sealedNotice, type RepositoryConfig, type RepositoryRegistry, type RepositoryTarget } from '@flow/shared'
import { Switch } from './profile-settings'
import { roleNames } from './setting-groups'
import { useOwnerGeneration } from './owner'

const availability = {
  disabled: 'Отключён', internal: 'Без кода и снимков', available: 'Учебный проект', unavailable: 'Проверьте адрес',
}
const linkTitles = { sentryProject: 'Проект Sentry', jiraProject: 'Проект Jira', mattermostChannel: 'Канал Mattermost' }
function defaults(target: RepositoryTarget): RepositoryConfig {
  return { id: target.id, remote: target.remote, defaultBranch: target.branches[0]!, source: 'clone',
    enabled: true, perimeter: true, agents: ['developer', 'reviewer'], workflows: [], test: 'pnpm test',
    setup: 'pnpm install --frozen-lockfile', links: target.company ? {} : { ...target.links } }
}
type Edit = { item: RepositoryConfig; expected: number | null; epoch: number }
const toggle = <T,>(items: T[], item: T) => items.includes(item) ? items.filter(id => id !== item) : [...items, item]
function Registry({ generation }: { generation: number }) {
  const [registry, set] = useState<RepositoryRegistry>()
  const [draft, edit] = useState<Edit>()
  const [busy, wait] = useState(false)
  const [error, warn] = useState('')
  const [reload, retry] = useState(0)
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let serial = 0
    const read = () => {
      const ticket = ++serial
      void api.repos.list({ generation }).then(result => {
        if (ticket === serial) { set(result); warn('') }
      }, () => { if (ticket === serial) { set(undefined); warn('Не удалось прочитать список проектов.') } })
    }
    const stop = api.on('settings.accessChanged', read)
    read()
    return () => { stop(); serial++ }
  }, [generation, reload])
  async function save(change: Edit) {
    const api = window.flow
    if (busy || !api) return
    const value = repositoryConfig.safeParse(change.item)
    const company = registry?.targets.find(t => t.id === change.item.id)?.company
    if (company && value.success && [value.data.setup, value.data.test, value.data.launch ?? ''].some(item => !knownRunner(item))) {
      warn('Команда должна начинаться с программы сборки: ' + repositoryRunners.join(', ') + '.'); return
    }
    if (company && value.success && [value.data.setup, value.data.launch ?? ''].some(item => !ownRunner(item))) {
      warn('Подготовка и запуск идут без песочницы, поэтому команды, которые скачивают и сразу запускают пакет, здесь не подходят: npx, npm exec, pnpm dlx. Добавьте пакет в зависимости проекта.'); return
    }
    if (company && value.success && !value.data.launch !== !value.data.address) {
      warn('Для проверки в браузере укажите и команду запуска, и адрес.'); return
    }
    if (!value.success) { warn('Проверьте адрес, ветку и команды. Исключите пароли и составные команды.'); return }
    wait(true)
    warn('')
    try {
      const update = { ...change, generation, item: value.data }
      set(await (change.expected === null ? api.repos.add(update) : api.repos.update(update)))
      edit(undefined)
    } catch { warn('Не удалось сохранить проект. Обновите список и сверьте адрес, связи и права.') }
    finally { wait(false) }
  }
  const feedback = error && <p role="alert">{error} <Button disabled={busy} onClick={() => { edit(undefined); retry(n => n + 1) }}>Обновить список</Button></p>
  if (!registry) return feedback || <p>Загружаем репозитории…</p>
  const { projects, targets, epoch } = registry
  const free = targets.filter(t => !projects.some(project => project.item.id === t.id))
  const item = draft?.item
  const target = targets.find(t => t.id === item?.id)
  function patch(part: Partial<RepositoryConfig>) {
    if (draft) edit({ ...draft, item: { ...draft.item, ...part } })
  }
  const company = targets.some(t => t.company)
  const choices = (key: keyof typeof linkTitles) => target?.company ? key === 'mattermostChannel' ? [] :
    target.company[key] : [target?.links[key]].filter((value): value is string => !!value)
  return <section className="repository-list" aria-label={company ? 'Репозитории компании' : 'Учебные репозитории'}>
    {feedback}
    {draft && item && target ? <div className="preference-note">
      <h3>{draft.expected ? 'Параметры проекта' : 'Новый репозиторий'}</h3>
      <fieldset className="repo-fields" disabled={busy}>
        <label>{company ? 'Проект GitLab' : 'Учебный проект'}<Select aria-label={company ? 'Проект GitLab' : 'Учебный проект'} className="flow-field" value={item.id} disabled={!!draft.expected}
          onChange={next => edit({ ...draft, item: defaults(free.find(t => t.id === next)!) })}>
          {(draft.expected ? [target] : free).map(t => <Option key={t.id}>{t.id}</Option>)}
        </Select></label>
        {target.company ? <label>Ветка<Field aria-label="Ветка" value={item.defaultBranch} maxLength={80} onChange={e => patch({ defaultBranch: e.target.value })} /></label> :
          <label>Ветка<Select aria-label="Ветка" className="flow-field" value={item.defaultBranch} onChange={next => patch({ defaultBranch: next })}>
          {target.branches.map(branch => <Option key={branch}>{branch}</Option>)}
        </Select></label>}
        <label className="repo-wide">Адрес Git<Field value={item.remote} maxLength={256} readOnly={!!target.company} onChange={e => patch({ remote: e.target.value })} /></label>
        <label className="repo-wide">Рабочая копия<Select aria-label="Рабочая копия" className="flow-field" value={item.source}
          onChange={next => patch({ source: next === 'local' ? 'local' : 'clone' })}>
          <Option value="clone">Клон в {registry.workspace}/repos/{item.id}</Option>
          {!target.company && <Option value="local">Учебная копия {registry.workspace}/repos/source-{item.id}</Option>}
        </Select></label>
        <label>Команда установки<Field value={item.setup} maxLength={160} onChange={e => patch({ setup: e.target.value })} /></label>
        <label>Команда тестов<Field value={item.test} maxLength={160} onChange={e => patch({ test: e.target.value })} /></label>
        {target.company && <>
          <label>Команда запуска для проверки<Field value={item.launch ?? ''} maxLength={160} placeholder="pnpm dev"
            onChange={e => patch({ launch: e.target.value || undefined })} /></label>
          <label>Адрес приложения<Field value={item.address ?? ''} maxLength={200} placeholder="http://127.0.0.1:3000/"
            onChange={e => patch({ address: e.target.value || undefined })} /></label>
        </>}
      </fieldset>
      <p>{target.company ? 'Команда начинается с программы сборки: ' + repositoryRunners.join(', ') +
        '. Без оболочки и путей. Тесты запускаются в рабочей копии прогона. Клон берётся по HTTPS с токеном подключения GitLab.' +
        ' Команду запуска и адрес на этом компьютере (localhost) задайте, если изменения нужно проверить в браузере: перед запуском появится карточка во «Входящих».' :
        'Поддерживаются учебные команды pnpm install, npm ci, pnpm test и npm test.'} Сохранение не запускает их и не обращается к серверу.</p>
      <Switch label="Код не покидает периметр" disabled={busy} checked={item.perimeter} onChange={perimeter => patch({ perimeter })}
        hint={item.perimeter ? sealedNotice.perimeter :
          'Codex получает код, изменения и снимки экрана этого репозитория в его процессах и вопросах.'} />
      <h4>Роли</h4><div className="preference-actions">{agentRoles.map(role => <Button key={role} disabled={busy}
        aria-pressed={item.agents.includes(role)} variant={item.agents.includes(role) ? 'tonal' : 'text'}
        onClick={() => patch({ agents: toggle(item.agents, role) })}>{roleNames[role]}</Button>)}</div>
      <h4>Процессы</h4><div className="preference-actions">{registry.workflows.map(id => <Button key={id}
        aria-pressed={item.workflows.includes(id)} variant={item.workflows.includes(id) ? 'tonal' : 'text'} disabled={busy}
        onClick={() => patch({ workflows: toggle(item.workflows, id) })}>{id === 'sentry-fix' ? 'Разбор ошибок' : id}</Button>)}</div>
      {item.workflows.filter(id => !registry.workflows.includes(id)).map(id => <Button key={id} variant="text" disabled={busy}
        onClick={() => patch({ workflows: toggle(item.workflows, id) })}>Убрать недоступный процесс · {id}</Button>)}
      <h4>Связи</h4><div className="repo-fields">
        {(Object.keys(linkTitles) as (keyof typeof linkTitles)[]).map(key =>
          <label key={key}>{linkTitles[key]}<Select aria-label={linkTitles[key]} className="flow-field" disabled={busy} value={item.links[key] ?? ''} onChange={next => {
            const links = { ...item.links }
            if (next) links[key] = next
            else delete links[key]
            patch({ links })
          }}><Option value="">Без связи</Option>{choices(key).map(value => <Option key={value}>{value}</Option>)}</Select></label>)}
      </div>
      <div className="preference-actions">
        <Button variant="primary" disabled={busy} onClick={() => void save(draft)}>Сохранить проект</Button>
        <Button disabled={busy} onClick={() => { edit(undefined); warn('') }}>Отмена</Button>
      </div>
    </div> : <>
      {projects.map(({ item: { revision, ...project }, availability: state, location }) => <article key={project.id}
        className="preference-note" aria-label={project.id}>
        <div className="preference-actions"><h3>{project.id}</h3><Chip>{state === 'available' && company ? 'Код доступен Codex' : availability[state]}</Chip></div>
        <p>{project.defaultBranch} · {location}</p>
        {state === 'internal' && <p>{sealedNotice.perimeter}</p>}
        <p>{Object.values(project.links).join(' · ') || 'Без связей'}</p>
        <div className="preference-actions">
          <Button variant="tonal" disabled={busy} onClick={() => edit({ expected: revision, item: project, epoch })}>Изменить проект</Button>
          <Button disabled={busy} onClick={() => void save({ expected: revision, epoch, item: { ...project, enabled: !project.enabled } })}>
            {project.enabled ? 'Отключить' : 'Включить'}
          </Button>
        </div>
      </article>)}
      {free[0] && <div><Button disabled={busy} variant="primary" onClick={() => edit({ expected: null, epoch, item: defaults(free[0]!) })}>
        Добавить репозиторий</Button></div>}
    </>}
  </section>
}
export function Repositories() {
  const generation = useOwnerGeneration()
  return generation === undefined ? <p>Для настройки репозиториев войдите в Codex.</p> :
    <Registry generation={generation} key={generation} />
}
