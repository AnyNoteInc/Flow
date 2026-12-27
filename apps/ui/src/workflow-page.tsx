import { useEffect, useState } from 'react'
import { Button, Chip, Switch } from '@flow/design-system'
import { dailyMailGraph, isConflict, isDailyMail, isExchangeMail, sameRevision, usesRemovedSteps, withoutRemovedSteps, workflowDocument, type EditorResult, type GraphRevision, type WorkflowTestReport, type RunDetail, type TemplateTopology,
  type VersionedWorkflow, type WorkflowDocument, type WorkflowRecord } from '@flow/shared'
import { ArrowRight, Check } from './icons'
import { Deployment, PublicationRequest } from './publication'
import { triggerText } from './trigger-text'
import { WorkflowAssistant } from './workflow-links'
import { TriggerForm } from './schedule-form'
import './schedule.css'
import { WorkflowTest } from './workflow-test'
import { WorkflowSteps } from './workflow-steps'
import { Versions, WorkflowRuns } from './workflow-history'
import { workflowLink } from './routes'

export function revisionOf(value: GraphRevision): GraphRevision {
  return { revision: value.revision, digest: value.digest }
}
type View = { template?: TemplateTopology; record?: WorkflowRecord; version?: VersionedWorkflow; detail?: RunDetail }
type Props = { id: string; run: string | null; scope?: number; live?: boolean }

async function loadView(api: NonNullable<Window['flow']>, id: string, run: string | null): Promise<View> {
  const detail = run ? await api.runs.get(run) : undefined
  if (detail && detail.workflowId !== id) throw new Error('Unexpected workflow')
  if (id === 'sentry-fix') {
    const template = await api.workflows.builtin()
    if (!template.length) throw new Error('Unavailable')
    return { template, detail }
  }
  if (detail) {
    if (!detail.version) throw new Error('Unversioned run')
    const version = await api.workflows.version({ id, revision: detail.version.revision })
    if (!sameRevision(version, detail.version)) throw new Error('Version mismatch')
    return { version, detail }
  }
  const record = await api.workflows.get(id)
  return { record, version: record.draft ?? record.published ?? undefined }
}

const tabs = { graph: 'Схема', runs: 'Прогоны', history: 'Версии' }
export function WorkflowPage({ id, run,scope, live = false }: Props) {
  const [tab, setTab] = useState<keyof typeof tabs>('graph')
  const [view, setView] = useState<View>()
  const [edited, edit] = useState<WorkflowDocument>()
  const [report, tested] = useState<WorkflowTestReport | null>(null)
  const [picked, pick] = useState('')
  const [attempt, refresh] = useState(0)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [trigger, showTrigger] = useState(false)
  const [helping, setHelping] = useState(false)
  const [testRefresh, reloadTest] = useState(0)
  const [external, setExternal] = useState<EditorResult>()
  const [message, setMessage] = useState('')
  const { record, version, detail, template } = view ?? {}
  const graph = edited ?? version?.graph
  const dirty = !!edited && JSON.stringify(edited) !== JSON.stringify(version?.graph)
  const selected = graph?.nodes.find(node => node.id === picked)?.id ??
    graph?.nodes.find(node => node.type === 'agent')?.id ?? template?.find(node => node.id === picked)?.id ?? template?.[0]?.id ?? ''
  const mail = graph && isDailyMail(graph)
  const exchange = mail && isExchangeMail(graph)
  const testable = !!record && !record.damagedDraft && record.applied?.status !== 'archived'
  const retired = !!graph && usesRemovedSteps(graph, live)
  const editable = testable && !mail && !retired
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let seq = 0
    const reload = () => {
      const ticket = ++seq
      loadView(api, id, run).then(result => {
        if (ticket !== seq) return
        setFailed(false)
        if (dirty || busy) {
          if (!sameRevision(result.record?.draft, record?.draft) || result.record?.damagedDraft)
            setMessage('Черновик изменён в другом окне. Скопируйте свои правки перед обновлением.')
        } else {
          setView(result)
          edit(undefined)
        }
      }, () => { if (ticket === seq) setFailed(true) })
    }
    const stops = run ? [
      api.on('runs.changed', row => { if (row.id === run) reload() }),
      api.on('run.step', row => { if (row.runId === run) reload() }),
    ] : [api.on('workflows.changed', row => { if (row.id === id) reload() })]
    if (!dirty && !busy) reload()
    return () => { ++seq; stops.forEach(stop => stop()) }
  }, [id, run, attempt, dirty, busy, record?.draft?.revision, record?.draft?.digest])

  async function openEditor() {
    if (!window.flow || !record?.draft || busy || dirty || helping) return
    setBusy(true)
    setMessage('')
    setExternal({ status: 'busy' })
    try {
      const result = await window.flow.workflows.edit({ id, version: revisionOf(record.draft) })
      setExternal(result.status === 'busy' ? { status: 'unavailable' } : result)
      if (result.status === 'changed') edit(result.graph)
    } catch { setExternal({ status: 'unavailable' }) }
    finally { setBusy(false) }
  }
  function reset() {
    setExternal(undefined)
    edit(undefined)
    setMessage('')
    refresh(value => value + 1)
  }
  async function save(change?: number | WorkflowDocument) {
    const api = window.flow
    if (!api || !record || busy) return
    const expected = record.draft ? revisionOf(record.draft) : null
    setMessage('')
    setBusy(true)
    try {
      if (typeof change === 'number') {
        if (usesRemovedSteps((await api.workflows.version({ id, revision: change })).graph, live)) {
          setMessage('В этой версии есть шаги, которых в «Потоке» больше нет. Её можно посмотреть, но нельзя восстановить.')
          return
        }
        await api.workflows.restore({ id, revision: change, expected, damagedDraft: record.damagedDraft })
      } else {
        const parsed = workflowDocument.safeParse(change ?? graph)
        if (!parsed.success) {
          setMessage('Проверьте поля. Нужны имя модели и инструкция без ссылок, ключей или выражений.')
          return
        }
        await api.workflows.saveDraft({ graph: parsed.data, expected })
      }
      reset()
      setTab('graph')
    } catch (error) {
      setMessage(isConflict(error) ? 'Черновик изменён в другом месте. Скопируйте свои правки, загрузите его с диска и повторите.' :
        'Не удалось записать черновик. Проверьте поля и повторите.')
    }
    finally { setBusy(false) }
  }
  return <section className="workflow-page">
    <div className="workflow-context">
      <a className="workflow-back" href="#/processes"><ArrowRight size={18} />Все процессы</a>
      {editable && graph && <Chip role="status">{dirty ? 'Есть несохранённые изменения' : 'Черновик сохранён'}</Chip>}
      {mail && record?.draft && !sameRevision(record.draft, record.applied) && <Chip role="status">Черновик сохранён</Chip>}
      {detail && <a href={workflowLink(id)}>К текущей схеме</a>}
    </div>
    {failed && <p role="alert">Не удалось открыть эту версию. <Button onClick={() => refresh(n => n + 1)}>Повторить</Button></p>}
    {!view ? !failed && <p>Открываем схему…</p> : <>
      <div className="workflow-toolbar">
        <div><h1>{graph?.name ?? (template ? 'Разбор ошибок' : id)}</h1>
          <p>{graph?.project ?? (template ? 'Встроенный процесс' : 'Схема недоступна')}
            {version && ' · Версия ' + version.revision}
            {detail && ' · Прогон от ' + new Date(detail.createdAt).toLocaleString('ru-RU')}</p>
        </div>
        {mail && live && testable && !record.conflict && <Button variant="tonal" disabled={busy || record.deployment === 'applying'}
          onClick={() => void save(dailyMailGraph(exchange ? 'apple' : 'okno'))}>
          {exchange ? 'Перейти на Apple Mail' : 'Перейти на Exchange через okno'}
        </Button>}
        {editable && graph && <div className="workflow-actions">
          {record?.draft && !record.conflict && <Button aria-expanded={trigger} disabled={busy || dirty || helping}
            onClick={() => showTrigger(!trigger)}>Способ запуска</Button>}
          {record?.draft && !record.conflict && <Button disabled={busy || dirty || helping}
            onClick={() => void openEditor()}>Открыть в n8n</Button>}
          {dirty && <Button variant="text" onClick={reset} disabled={busy}>Отменить правки</Button>}
          <Button variant="primary" disabled={!dirty || busy} onClick={() => void save()}><Check size={18} />Сохранить</Button>
        </div>}
      </div>
      {editable && graph && record?.draft && external?.status !== 'changed' &&
        <Switch label="Память Codex в прогонах" disabled={busy || helping} checked={graph.memory !== false}
          onChange={on => { const { memory, ...rest } = graph; void memory; edit(on ? rest : { ...rest, memory: false }) }}
          hint="Отдельно от чата, тестовые прогоны без памяти. Действует после публикации." />}
      {graph?.trigger.kind === 'schedule' && <p className="workflow-cadence">Расписание · {triggerText(graph.trigger)}</p>}
      {mail && <p>{exchange
        ? <>Поиск okno проверит уже прочитанные письма в папке «Входящие» Exchange. Apple Mail можно закрыть.</>
        : <>В Apple Mail выберите «Входящие» в разделе Exchange. Общая папка в «Избранном» не подходит.
          Computer Use проверит только видимые строки с отметкой о прочтении.</>}
        {' '}Модель получит темы и фрагменты до 50 прочитанных писем {exchange ? 'за неделю, по которым ещё не было сводки' : 'за сутки'}. Дату и отправителя добавит «Поток».
        После сна учтём пропущенное время. Процесс не открывает и не меняет письма. Подтвердите сохранение сводок
        во <a href="#/inbox">«Входящих»</a>, чтобы найти их в <a href="#/memory?tab=processes">памяти процессов</a>.</p>}
      {mail && live && testable && !record.conflict && <p>Смена источника создаёт черновик. Для перехода протестируйте его
        и подтвердите публикацию во <a href="#/inbox">«Входящих»</a>.</p>}
      {retired && record && <div className="workflow-external">
        <p>Этот процесс работал с {live ? 'каналами связи или с подключениями к Sentry, Jira и GitLab' : 'каналами связи'}. Их в «Потоке» больше нет, поэтому он не запускается.</p>
        {testable && !record.conflict && record.deployment !== 'applying' && <>
          <p>Можно убрать такие шаги и проверить черновик заново или отправить процесс в архив.{graph.trigger.kind === 'event' && ' Запуск по событию станет ручным.'}</p>
          <Button variant="tonal" disabled={busy} onClick={() => void save(withoutRemovedSteps(graph, live))}>Убрать эти шаги</Button>
        </>}
      </div>}
      {template && detail && <p>Для этого прогона версия шаблона не записана. Показана текущая схема.
        Статусы относятся к выполненным шагам. <a href={'#/processes?run=' + detail.id}>Открыть шаги прогона</a></p>}
      {trigger && record?.draft && editable && !dirty && !busy && <div className="workflow-external">
        <TriggerForm key={record.draft.revision} live={live} draft={record.draft} initial={record.draft.graph.trigger}
          saved={() => { showTrigger(false); reset() }} cancel={() => showTrigger(false)} />
      </div>}
      {external && external.status !== 'cancelled' && <section className="workflow-external" aria-live="polite">
        {external.status === 'changed' ? <>
          <h3>Правки из n8n · Версия {external.version.revision}</h3>
          <ul>{external.changes.map((line, i) => <li key={i}>{line}</li>)}</ul>
          <p>Сохраните черновик или отмените правки. Действующая версия останется прежней.</p>
        </> : <p role={external.status === 'busy' ? 'status' : 'alert'}>{external.status === 'busy'
          ? 'Открываем изолированную копию. Измените имена, порядок, связи или позиции шагов, сохраните в n8n и закройте окно.'
          : external.status === 'stale' ? 'Черновик изменился. Правки из n8n не применены.'
          : external.status === 'invalid' ? 'Редактор вернул неподдерживаемую схему. Сохраните одну цепочку из исходных шагов.'
          : 'Изолированный редактор недоступен. Проверьте локальный движок и повторите попытку.'}</p>}
      </section>}
      {record && <Deployment live={live} record={record} disabled={busy || dirty} />}
      {record?.conflict && <p role="alert">Изменён файл опубликованной версии. Новые запуски приостановлены.</p>}
      {record?.damagedDraft && <p role="alert">Черновик повреждён. Откройте «Версии», чтобы восстановить его.</p>}
      {message && <p role="alert">{message} <Button onClick={reset} disabled={busy}>Загрузить с диска</Button></p>}
      <div className="workflow-controls">
        <nav aria-label="Разделы процесса" className="workflow-tabs">
          {(Object.keys(tabs) as (keyof typeof tabs)[]).map(key => key !== 'history' || record ?
            <Button key={key} variant={key === tab ? 'tonal' : 'text'} aria-pressed={tab === key}
              onClick={() => setTab(key)}>{tabs[key]}</Button> : null)}
        </nav>
        {record?.draft && editable && !dirty && !busy && <WorkflowAssistant live={live} draft={record.draft} busy={helping}
          canRun={record.deployment === 'ready' && sameRevision(record.applied, record.draft)}
          setBusy={setHelping} refreshed={() => { reloadTest(n => n + 1); refresh(n => n + 1) }} />}
      </div>
      {record?.draft && testable && !retired && !helping && !busy && graph && record.deployment !== 'applying' && <WorkflowTest key={record.draft.revision + '-' + testRefresh} draft={record.draft} graph={graph}
        dirty={dirty} changed={tested} />}
      {record && !helping && !busy && <PublicationRequest record={record} report={report} dirty={dirty} />}
      {tab === 'graph' && (graph || template ? <WorkflowSteps {...{ graph, template, run: detail, selected, pick, live }}
        edit={editable && !busy && !helping && external?.status !== 'changed' ? edit : undefined} /> : <p>Откройте «Версии», чтобы выбрать сохранённую схему.</p>)}
      {tab === 'history' && record && <Versions record={record} restore={rev => void save(rev)}
        disabled={dirty || busy || record.applied?.status === 'archived'} />}
      {tab === 'runs' && <WorkflowRuns key={scope} id={id} />}
    </>}
  </section>
}
