import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button, Dialog, Field, Menu, Notice, Switch, type MenuAction } from '@flow/design-system'
import { dailyMailGraph, duplicateStep, graphIssues, insertStep, isDailyMail, isExchangeMail, moveStep, newStep, orderIssue, removeStep, replaceStep, removedTrigger, sameRevision, triggerIssue, usesRemovedSteps, whyNot, withoutRemovedSteps,
  type GraphIssue, type OfferedStep, type PublicationCard, type PublishInput, type RemoveResult, type VersionedWorkflow, type WorkflowDocument, type WorkflowRecord, type WorkflowTrigger } from '@flow/shared'
import { Add, Archive, Copy, MoreVertical, Play, Redo, Science, Sparkle, Square, Trash2, Tune, Undo } from './icons'
import { useDraft } from './graph-editor'
import { useLastRun } from './last-run'
import { workflowLink } from './routes'
import { SidePanel } from './side-panel'
import { StartPanel } from './start-panel'
import { insertPlace, StepPalette } from './step-palette'
import { Setting, StepPanel, type StepEdit } from './step-panel'
import { MailBlock, mailInfo } from './mail-block'
import { focusTile, startTile, WorkflowCanvas, type CanvasEdit } from './workflow-canvas'
import { checkFailures, forgetCheck, startCheck, stopCheck, useCheck } from './workflow-check'
import { WorkflowFrame, type ProcessTab } from './workflow-frame'
import { Versions, WorkflowRuns } from './workflow-history'
import { WorkflowAssistant } from './workflow-links'
import { blockTexts } from './workflow-status'

const saveStates = { saved: 'сохранено', waiting: 'сохраняем…', saving: 'сохраняем…', invalid: 'не сохранено', conflict: 'не сохранено', failed: 'не сохранено' }
const startFields = ['cron', 'timeZone', 'event', 'source', 'trigger']
const refusals: Record<Extract<RemoveResult, { ok: false }>['reason'], string> = {
  published: 'Процесс уже публиковали: его можно только убрать в архив.',
  runs: 'У процесса есть прогоны, поэтому удалить его нельзя.',
  changed: 'Черновик изменился. Проверьте его и повторите.',
}
type Side = { kind: 'palette'; after?: string | null } | { kind: 'settings' | 'codex' }

/** A card of this process that waits for a decision in «Входящие». */
function usePending(id: string) {
  const [card, setCard] = useState<PublicationCard>()
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let ticket = 0
    const read = () => {
      const mine = ++ticket
      api.inbox.publications().then(cards => { if (mine === ticket) setCard(cards.find(item => item.status === 'pending' && item.content.workflowId === id)) }, () => {})
    }
    const stops = [api.on('inbox.publication', read), api.on('workflows.changed', row => { if (row.id === id) read() })]
    read()
    return () => { ticket++; stops.forEach(stop => stop()) }
  }, [id])
  return card
}

export function WorkflowEditor({ record, shown, start, scope, live }: {
  record: WorkflowRecord; shown: VersionedWorkflow; start: string; scope?: number; live: boolean
}) {
  const { id, draft, published, applied, deployment } = record
  const { graph, change, saving, issues, saver, canUndo, canRedo } = useDraft(record, shown.graph, live)
  const { check, report } = useCheck(id, draft)
  const pending = usePending(id), run = useLastRun(id)
  const [tab, setTab] = useState<ProcessTab>('graph')
  const [selected, setSelected] = useState(start)
  const [side, setSide] = useState<Side>()
  const [notice, tell] = useState('')
  const [busy, wait] = useState(false)
  const [asking, setAsking] = useState(false)
  const [deleting, setDeleting] = useState(false)

  const mail = isDailyMail(graph), archived = applied?.status === 'archived', active = applied?.status === 'active'
  const changed = !active || !sameRevision(draft ?? published, applied)
  const checking = !!check?.running
  const editable = !archived && !record.damagedDraft && !mail
  const editing = editable && !checking && !busy && !asking && deployment !== 'applying'

  const pick = useCallback((next: string) => { setSelected(next); setSide(undefined) }, [])
  const open = useCallback((next?: Side) => { setSide(next); if (next) setSelected('') }, [])
  const actions = useMemo(() => {
    const apply = (next: WorkflowDocument, mark?: string) => { tell(''); change({ kind: 'change', graph: next, mark }) }
    function insert(type: OfferedStep, wanted?: string | null, at?: { x: number; y: number }) {
      const place = insertPlace(graph, type, wanted, at)
      if (place === undefined) return tell(whyNot(graph, type) ?? '')
      const step = newStep(graph, type)
      const next = insertStep(graph, step, place)
      apply(next)
      pick(step.id)
      // An unfinished block takes the keyboard into its empty field.
      if (!graphIssues(next, live).some(issue => issue.node === step.id)) focusTile(step.id)
    }
    const moved = (step: string, by: -1 | 1) => {
      const at = graph.nodes.findIndex(node => node.id === step) + by
      return at < 0 || at >= graph.nodes.length ? undefined : moveStep(graph, step, (by > 0 ? graph.nodes[at] : graph.nodes[at - 1])?.id ?? null)
    }
    const blocked: StepEdit['blocked'] = (step, by) => {
      const next = moved(step, by)
      return next ? orderIssue(next, next.nodes) : by < 0 ? 'Это первый блок.' : 'Это последний блок.'
    }
    const canvas: CanvasEdit = {
      change: apply, add: after => open({ kind: 'palette', after }), drop: (type, at) => insert(type, undefined, at), refuse: tell,
      remove(step) {
        const next = removeStep(graph, step), refused = orderIssue(next, next.nodes)
        if (refused) return tell(refused)
        const at = graph.nodes.findIndex(node => node.id === step)
        apply(next)
        pick('')
        focusTile((next.nodes[at] ?? next.nodes.at(-1))?.id)
      },
      duplicate(step) {
        const next = duplicateStep(graph, step)
        if ('refused' in next) return tell(next.refused)
        apply(next.graph)
        pick(next.id)
      },
      shift(step, by) {
        const reason = blocked(step, by), next = moved(step, by)
        if (reason || !next) return tell(reason ?? '')
        apply(next)
        // The tile is drawn at another place, and the keyboard goes with it; a button of the panel keeps the focus.
        if (document.activeElement?.closest('[data-tile]')) focusTile(step)
      },
    }
    const panel: StepEdit = { update: (step, mark) => apply(replaceStep(graph, step), mark), seal: () => change({ kind: 'seal' }),
      shift: canvas.shift, duplicate: canvas.duplicate, remove: canvas.remove, blocked }
    const trigger = (next: WorkflowTrigger, mark?: string) => {
      const refused = triggerIssue(graph.nodes, next)
      if (refused) tell(refused); else apply({ ...graph, trigger: next, schemaVersion: 1 }, mark)
    }
    return { insert, canvas, panel, trigger, apply }
  }, [graph, live, change, pick, open])

  // Undo works everywhere on the page except in a field, which has its own.
  useEffect(() => {
    if (!editing) return
    function press(event: KeyboardEvent) {
      const key = event.key.toLowerCase(), again = key === 'y' || (key === 'z' && event.shiftKey)
      if (!(event.metaKey || event.ctrlKey) || !['z', 'y'].includes(key) || (event.target as Element).closest('input, textarea, dialog')) return
      event.preventDefault()
      tell('')
      change({ kind: again ? 'redo' : 'undo' })
    }
    window.addEventListener('keydown', press)
    return () => window.removeEventListener('keydown', press)
  }, [change, editing])

  const problems = useMemo(() => {
    const found = new Map<string, string>()
    for (const { node, field, text } of issues) {
      const at = node ?? (startFields.includes(field) ? startTile : '')
      if (!found.has(at)) found.set(at, field === 'type' || at === startTile && removedTrigger(graph.trigger, live) ? 'Не работает' : text)
    }
    return found
  }, [issues, graph.trigger, live])
  const states = useMemo(() => check?.blocks.size ? new Map([...check.blocks].map(([node, { status }]) => [node, status])) : undefined, [check])
  const nameOf = (node?: string) => graph.nodes.find(item => item.id === node)?.name
  const explain = (issue: GraphIssue, { nodes }: WorkflowDocument) => (issue.node ? 'Блок «' + nodes.find(item => item.id === issue.node)?.name + '». ' : '') + issue.text

  /** The confirmed version of what is on the screen. Otherwise the person sees what is missing. */
  async function settled() {
    const issue: GraphIssue | undefined = issues[0]
    if (issue) {
      pick(issue.node ?? (startFields.includes(issue.field) ? startTile : ''))
      if (!issue.node && !startFields.includes(issue.field)) open({ kind: 'settings' })
      return void tell(explain(issue, graph))
    }
    const { saved, version } = await saver.flush()
    if (!saved || version) return version
    // The file of the draft is gone: what the screen shows becomes the draft again.
    const { revision, digest } = await window.flow!.workflows.saveDraft({ graph, expected: null })
    return { revision, digest }
  }
  async function act(work: () => Promise<void>, failed: string) {
    if (busy || !window.flow) return
    wait(true)
    tell('')
    try { await work() } catch { tell(failed) } finally { wait(false) }
  }
  const runCheck = () => act(async () => {
    const version = await settled()
    if (version) { setTab('graph'); void startCheck(id, version) }
  }, 'Не удалось начать проверку.')
  const request = (action: PublishInput['action'], again = false) => act(async () => {
    const version = action === 'publish' && !again ? await settled() : published
    if (!version) return
    // A version of an earlier release may hold text that is no longer allowed: only a corrected draft can be published.
    const issue = again && graphIssues(published!.graph, live)[0]
    if (issue) return tell(explain(issue, published!.graph))
    const card = await window.flow!.workflows.requestPublication({ id, action, version: { revision: version.revision, digest: version.digest } })
    window.location.hash = '#/inbox?item=' + card.id
  }, mail ? 'Не удалось подготовить публикацию. Проверьте вход в ChatGPT и доступ к почте.' : 'Не удалось подготовить публикацию. Проверьте процесс ещё раз.')
  const launch = () => act(async () => {
    const { runId } = await window.flow!.runs.start({ workflowId: id, version: { revision: published!.revision, digest: published!.digest } })
    window.location.hash = workflowLink(id, runId)
  }, 'Процесс не запустился. Проверьте вход в ChatGPT и повторите.')
  const copy = () => act(async () => {
    if (editable) await saver.flush()
    const next = await window.flow!.workflows.create({ kind: 'copy', id })
    window.location.hash = workflowLink(next.graph.id)
  }, 'Не удалось сделать копию.')
  const remove = () => act(async () => {
    setDeleting(false)
    if (editable) await saver.flush()
    const base = editable ? saver.base() : draft
    const result = await window.flow!.workflows.remove({ id, expected: base && { revision: base.revision, digest: base.digest }, damagedDraft: record.damagedDraft })
    if (!result.ok) return tell(refusals[result.reason])
    window.location.hash = '#/processes'
  }, 'Не удалось удалить черновик.')
  const restore = (revision: number) => act(async () => {
    if (editable) await saver.flush()
    const { graph: old } = await window.flow!.workflows.version({ id, revision }), issue = graphIssues(old, live)[0]
    if (issue) return tell('Эту версию нельзя вернуть. ' + explain(issue, old))
    const base = editable ? saver.base() : draft
    await window.flow!.workflows.restore({ id, revision, expected: base && { revision: base.revision, digest: base.digest }, damagedDraft: record.damagedDraft })
    setTab('graph')
  }, 'Не удалось вернуть эту версию.')
  const switchMail = () => act(async () => {
    await window.flow!.workflows.saveDraft({ graph: dailyMailGraph(isExchangeMail(graph) ? 'apple' : 'okno'), expected: draft && { revision: draft.revision, digest: draft.digest } })
  }, 'Не удалось сменить почту.')

  const stage = archived ? 'В архиве' : deployment === 'applying' ? 'Публикуем…' : !applied ? 'Черновик' : !active ? 'Снят с публикации' :
    published && usesRemovedSteps(published.graph, live) ? 'Не запускается' :
    changed ? 'Опубликован, есть новые правки' : 'Опубликован'
  const runnable = active && deployment === 'ready' && !!published && !usesRemovedSteps(published.graph, live)
  const idle = busy || asking || deployment === 'applying'
  const main = archived || record.damagedDraft ? null :
    checking ? <Button onClick={() => stopCheck(id)}><Square size={18} />Остановить проверку</Button> :
    changed ? report && saving === 'saved' ? <Button variant="primary" disabled={idle} onClick={() => void request('publish')}>Опубликовать</Button> :
      <Button variant="primary" disabled={idle || saving === 'conflict'} onClick={() => void runCheck()}><Science size={18} />Проверить</Button> :
    runnable && published.graph.trigger.kind === 'chat' ? <a className="flow-button" data-variant="primary" href="#/overview">Открыть чат</a> :
    runnable ? <Button variant="primary" disabled={idle} onClick={() => void launch()}><Play size={18} />Запустить</Button> : null
  const more: MenuAction[] = [
    ...editable ? [{ label: 'Настройки процесса', icon: <Tune size={20} />, onSelect: () => { setTab('graph'); open({ kind: 'settings' }) } }] : [],
    ...!checking && !archived && (report || !changed) ? [{ label: 'Проверить ещё раз', icon: <Science size={20} />, onSelect: () => void runCheck() }] : [],
    { label: 'Сделать копию', icon: <Copy size={20} />, onSelect: () => void copy() },
    ...active && published ? [{ label: 'Снять с публикации', icon: <Square size={20} />, onSelect: () => void request('unpublish') }] : [],
    ...published && !archived ? [{ label: 'Убрать в архив', icon: <Archive size={20} />, onSelect: () => void request('archive') }] : [],
    ...!applied ? [{ label: 'Удалить черновик', icon: <Trash2 size={20} />, danger: true, onSelect: () => setDeleting(true) }] : [],
  ]

  const step = graph.nodes.find(node => node.id === selected)
  const closeSide = () => { setSide(undefined); setSelected(''); focusTile(selected || startTile) }
  const codex = editable && !!draft && !record.conflict
  return <>
    <WorkflowFrame tab={tab} onTab={setTab} tabs={['graph', 'runs', 'history']}
      title={<><h1>{graph.name}</h1><input className="workflow-name" aria-label="Название процесса" value={graph.name} maxLength={100} readOnly={!editing} spellCheck={false}
        onChange={event => actions.apply({ ...graph, name: event.target.value }, '@name')} onBlur={() => change({ kind: 'seal' })}
        onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur() }} /></>}
      status={stage + (editable && !checking ? ' · ' + saveStates[saving] : checking ? ' · идёт проверка' : '')}
      actions={<>{changed && runnable && !checking && published.graph.trigger.kind !== 'chat' && <Button disabled={idle} onClick={() => void launch()}><Play size={18} />Запустить версию {published.revision}</Button>}
        {main}<Menu label="Другие действия" icon={<MoreVertical size={20} />} actions={more} disabled={idle} /></>}
      tools={tab === 'graph' && editable && !checking && <>
        <Button variant="icon" aria-label="Отменить" title="Отменить (⌘Z)" disabled={!canUndo || !editing} onClick={() => change({ kind: 'undo' })}><Undo size={20} /></Button>
        <Button variant="icon" aria-label="Вернуть" title="Вернуть (⇧⌘Z)" disabled={!canRedo || !editing} onClick={() => change({ kind: 'redo' })}><Redo size={20} /></Button>
        {codex && <Button variant="text" aria-expanded={side?.kind === 'codex'} disabled={busy} onClick={() => open(side?.kind === 'codex' ? undefined : { kind: 'codex' })}><Sparkle size={20} />Изменить с Codex</Button>}
        <Button variant="tonal" aria-expanded={side?.kind === 'palette'} disabled={!editing} onClick={() => open(side?.kind === 'palette' ? undefined : { kind: 'palette' })}><Add size={20} />Добавить блок</Button>
      </>}
      notices={<Notices {...{ record, saving, saver, pending, busy: idle }} scheduled={graph.trigger.kind === 'schedule'}
        checked={!!report && saving === 'saved' && changed && !checking && !pending} failed={check && !check.running && check.failed ? check.failed : undefined}
        block={nameOf([...check?.blocks ?? []].find(([, item]) => item.status === 'failed')?.[0])} close={() => forgetCheck(id)}
        replaced={!!published && usesRemovedSteps(published.graph, live)}
        retired={!archived && usesRemovedSteps(graph, live) ? { live, manual: removedTrigger(graph.trigger, live), clear: editing ? () => actions.apply(withoutRemovedSteps(graph, live)) : undefined } : undefined}
        notice={notice || (!step && !side ? problems.get('') : '') || ''} dismiss={() => tell('')}
        renew={() => void request('publish', true)} retry={() => void act(async () => { await window.flow!.workflows.retryDeployment(id) }, 'Не удалось повторить публикацию.')}
        versions={() => setTab('history')} />}>
      {tab === 'runs' ? <WorkflowRuns key={scope} id={id} /> :
        tab === 'history' ? <Versions record={record} restore={revision => void restore(revision)} disabled={archived || checking || idle} /> : <>
          <WorkflowCanvas graph={graph} live={live} selected={selected} pick={pick} problems={problems} states={states} edit={editing ? actions.canvas : undefined} />
          {side?.kind === 'palette' && editing ? <StepPalette graph={graph} after={side.after} insert={actions.insert} close={closeSide} /> :
            side?.kind === 'settings' ? <ProcessSettings {...{ graph, problems }} issues={issues} apply={editing ? actions.apply : undefined} seal={() => change({ kind: 'seal' })} close={closeSide} /> :
            side?.kind === 'codex' && draft && !checking ? <WorkflowAssistant {...{ live, asking, setAsking }} flush={async () => (await saver.flush()).version} graph={graph}
              canRun={runnable && !changed} close={closeSide} /> :
            selected === startTile ? <StartPanel trigger={graph.trigger} live={live} update={editing ? actions.trigger : undefined} seal={() => change({ kind: 'seal' })} issue={removedTrigger(graph.trigger, live) ? undefined : problems.get(startTile)} run={run} close={closeSide} /> :
            step && <StepPanel key={step.id} {...{ step, graph, live, issues, run }} edit={editing ? actions.panel : undefined} check={check?.blocks.get(step.id)} close={closeSide} info={mail ? mailInfo(graph) : undefined}
              locked={mail ? undefined : checking ? 'Пока идёт проверка, настройки менять нельзя.' : archived ? 'Процесс в архиве. Чтобы изменить его, сделайте копию.' : undefined}>
              {mail ? <MailBlock graph={graph} busy={idle || checking} copy={() => void copy()} change={live && !archived && !record.conflict ? () => void switchMail() : undefined} /> : undefined}
            </StepPanel>}
        </>}
    </WorkflowFrame>
    {deleting && <Dialog title="Удалить черновик?" onClose={() => setDeleting(false)} actions={<>
      <Button variant="text" onClick={() => setDeleting(false)}>Отмена</Button><Button variant="primary" onClick={() => void remove()}>Удалить</Button></>}>
      <p>Процесс «{graph.name}» и его версии пропадут. Вернуть их будет нельзя.</p></Dialog>}
  </>
}

/** One line about what needs the person now; the most pressing one, not all of them. */
function Notices({ record, saving, saver, scheduled, pending, checked, failed, block, retired, replaced, notice, busy, dismiss, close, renew, retry, versions }: {
  record: WorkflowRecord; saving: keyof typeof saveStates; saver: ReturnType<typeof useDraft>['saver']; scheduled: boolean; pending?: PublicationCard; checked: boolean
  failed?: keyof typeof checkFailures; block?: string; notice: string
  /** The process is built on what «Поток» no longer has. `manual`: its start goes too. */
  retired?: { live: boolean; manual: boolean; clear?: () => void }; busy: boolean
  /** The version that was published is built on it, and the draft no longer is. */
  replaced: boolean
  dismiss: () => void; close: () => void; renew: () => void; retry: () => void; versions: () => void
}) {
  const { blocked, deployment } = record
  if (saving === 'conflict') return <Notice kind="warning" action={<>
    <Button variant="text" onClick={() => void saver.takeTheirs()}>Взять новую версию</Button><Button variant="tonal" onClick={() => void saver.keepMine()}>Оставить мои правки</Button></>}>
    Черновик изменили в другом месте. Ваши правки ещё не сохранены.</Notice>
  if (record.damagedDraft) return <Notice kind="error" action={<Button variant="text" onClick={versions}>Открыть версии</Button>}>Файл черновика повреждён. Верните одну из сохранённых версий.</Notice>
  if (saving === 'failed') return <Notice kind="error" action={<Button variant="text" onClick={() => void saver.push()}>Повторить</Button>}>
    {scheduled ? 'Черновик не сохранён. Возможно, у расписания нет ни одной подходящей даты.' : 'Черновик не сохранён.'}</Notice>
  if (notice) return <Notice kind="warning" action={<Button variant="text" onClick={dismiss}>Понятно</Button>}>{notice}</Notice>
  if (retired) return <Notice kind="warning" action={retired.clear && <Button variant="tonal" onClick={retired.clear}>Убрать эти шаги</Button>}>
    Этот процесс работал с {retired.live ? 'каналами связи или с подключениями к Sentry, Jira и GitLab' : 'каналами связи'}. Их в «Потоке» больше нет, поэтому он не запускается. {retired.manual && 'Без них его можно будет запускать вручную. '}Другой путь — архив.</Notice>
  if (failed) return <Notice kind={failed === 'cancelled' ? 'info' : 'error'} action={<Button variant="text" onClick={close}>Закрыть</Button>}>{block && 'Блок «' + block + '». '}{checkFailures[failed]}</Notice>
  if (deployment === 'failed') return <Notice kind="error" action={<Button variant="text" disabled={busy} onClick={retry}>Повторить</Button>}>Публикация не завершилась. Дождитесь конца прогонов и повторите.</Notice>
  if (record.conflict) return <Notice kind="error">Файл опубликованного процесса изменили не в «Потоке». Новые запуски остановлены: проверьте схему и опубликуйте её снова.</Notice>
  if (pending) return <Notice action={<a href={'#/inbox?item=' + pending.id}>Открыть решение</a>}>
    {pending.content.action === 'publish' ? 'Публикация ждёт вашего решения. Если изменить процесс, её нужно будет запросить снова.' : 'Процесс работает, пока вы не примете решение во «Входящих».'}</Notice>
  if (deployment === 'blocked' && !(replaced && checked)) return <Notice kind="warning" action={blocked === 'rights' && record.published ? <Button variant="tonal" disabled={busy} onClick={renew}>Подтвердить ещё раз</Button> : undefined}>
    {replaced ? 'В опубликованной версии есть шаги, которых в «Потоке» больше нет, поэтому она не запускается. Проверьте черновик и опубликуйте его.' : blockTexts[blocked ?? 'decision']}</Notice>
  if (checked) return <Notice>Проверка пройдена. Нажмите на блок, чтобы увидеть его ответ, или опубликуйте процесс.</Notice>
  return null
}

function ProcessSettings({ graph, issues, apply, seal, close }: {
  graph: WorkflowDocument; issues: GraphIssue[]; apply?: (graph: WorkflowDocument, mark?: string) => void; seal: () => void; close: () => void
}) {
  const issue = (field: string) => issues.find(item => !item.node && item.field === field)?.text
  return <SidePanel title="Настройки процесса" close={close}><div className="step-panel"><section className="step-settings">
    <Setting label="Название" issue={issue('name')}><Field value={graph.name} maxLength={100} readOnly={!apply} onChange={event => apply?.({ ...graph, name: event.target.value }, '@name')} onBlur={seal} /></Setting>
    <Setting label="Проект" issue={issue('project')} hint="Имя репозитория, если процесс о нём: агенты увидят заметки памяти этого проекта.">
      <Field value={graph.project} maxLength={64} readOnly={!apply} spellCheck={false} onChange={event => apply?.({ ...graph, project: event.target.value }, '@project')} onBlur={seal} /></Setting>
    <Switch label="Память Codex" hint="Codex помнит прошлые прогоны этого процесса. С чатом эта память не связана." disabled={!apply} checked={graph.memory !== false}
      onChange={on => { const { memory, ...rest } = graph; void memory; apply?.(on ? rest : { ...rest, memory: false }) }} />
  </section></div></SidePanel>
}
