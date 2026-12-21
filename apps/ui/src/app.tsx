import { Component, lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Button } from '@flow/design-system'
import type { NoticeKind } from '@flow/shared'
import { useAccount } from './account'
import { usePreferences } from './preferences'
import { Inbox, useInbox } from './inbox'
import { QuickJump, Sidebar } from './navigation'
import { inbox, inboxHistory, messages, resolveRoute, type Route } from './routes'
import { sectionId } from './setting-groups'
import { DeploymentBanner } from './deployment'

const Chat = lazy(() => import('./chat').then(module => ({ default: module.Chat })))
const Connections = lazy(() => import('./connections').then(module => ({ default: module.Connections })))
const BrowserReadiness = lazy(() => import('./connections').then(module => ({ default: module.BrowserReadiness })))
const WorkflowReportPage = lazy(() => import('./workflow-links').then(module => ({ default: module.WorkflowReportPage })))
const Memory = lazy(() => import('./process-memory').then(module => ({ default: module.Memory })))
const Settings = lazy(() => import('./settings').then(module => ({ default: module.Settings })))
const Processes = lazy(() => import('./engine').then(module => ({ default: module.Processes })))
const Logs = lazy(() => import('./logs').then(module => ({ default: module.Logs })))
const Activity = lazy(() => import('./activity').then(module => ({ default: module.Activity })))
const Overview = lazy(() => import('./overview').then(module => ({ default: module.Overview })))
const Watches = lazy(() => import('./watches').then(module => ({ default: module.Watches })))
const Schedule = lazy(() => import('./schedule').then(module => ({ default: module.Schedule })))
const MailPage = lazy(() => import('./mail-page').then(module => ({ default: module.MailPage })))
const WorkflowPage = lazy(() => import('./workflow-page').then(module => ({ default: module.WorkflowPage })))

// Keeps the shell usable when a section fails to load or render: the
// navigation stays and the section can be reopened from scratch.
class SectionBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() {
    if (!this.state.failed) return this.props.children
    return <div className="section-error" role="alert">
      <p>Не удалось открыть раздел.</p>
      <Button variant="tonal" onClick={() => window.location.reload()}>Повторить</Button>
    </div>
  }
}

function subscribe(listener: () => void) {
  window.addEventListener('hashchange', listener)
  return () => window.removeEventListener('hashchange', listener)
}

function Notice() {
  const [notice, show] = useState<NoticeKind>()
  useEffect(() => {
    let timer: number | undefined
    const stop = window.flow?.on('settings.notice', kind => {
      clearTimeout(timer)
      show(kind)
      timer = window.setTimeout(() => show(undefined), 4000)
    })
    return () => { stop?.(); clearTimeout(timer) }
  }, [])
  const element = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const popover = element.current
    if (popover && !popover.matches(':popover-open')) popover.showPopover()
  }, [notice])
  return notice && <div ref={element} className="app-notice" popover="manual" role="status">
    {{ inbox: 'Новое решение во «Входящих»', watch: 'Сработало наблюдение', example: 'Поток · Проверка уведомлений' }[notice]}
  </div>
}

export function App() {
  const preferences = usePreferences()
  const account = useAccount()
  const decisions = useInbox(account.account?.mode === 'live')
  const [compact, setCompact] = useState<boolean>()
  const [narrow, setNarrow] = useState(() => matchMedia('(max-width: 1060px)').matches)
  useEffect(() => {
    const media = matchMedia('(max-width: 1060px)')
    const resize = () => { setNarrow(media.matches); setCompact(undefined) }
    media.addEventListener('change', resize)
    return () => media.removeEventListener('change', resize)
  }, [])
  const layout = preferences.values?.general.layout
  useEffect(() => setCompact(undefined), [layout])
  const collapsed = compact ?? (layout === 'compact' || (layout !== 'expanded' && narrow))
  const content = useRef<HTMLElement>(null)
  const working = account.account?.mode === 'replay' || account.account?.mode === 'live'
  const hash = useSyncExternalStore(subscribe, () => window.location.hash)
  const route: Route = resolveRoute(hash)
  const params = new URLSearchParams(hash.split('?')[1])
  const {runScope}=decisions.conversations
  const workflow = params.get('workflow')
  const test = params.get('test')
  const thread = params.get('thread') ?? undefined
  useEffect(() => {
    document.title = `${route.label} · Поток`
    content.current?.scrollTo(0, 0)
  }, [route, hash])

  return (
    <>
      <Sidebar route={route} count={decisions.pending.length} collapsed={collapsed} toggle={() => setCompact(!collapsed)} />
      <main ref={content}>
        <QuickJump account={account.account} shortcuts={preferences.values?.general.shortcuts} />
        <Notice />
        <DeploymentBanner />
        <div className="page" key={route.id}>
          {!(route.id === 'processes' && workflow && !test) &&
            <h1>{route === messages || route === inboxHistory ? 'Входящие' : route.label}</h1>}
          <SectionBoundary>
          {(route === inbox || route === messages || route === inboxHistory) &&
            <Inbox key={route === messages ? 'messages' : params.get('item') ?? 'all'} itemId={params.get('item') ?? undefined} tab={route === messages ? 'messages' : route === inboxHistory ? 'history' : 'pending'}
              data={decisions} replay={account.account?.mode === 'replay'} />}
          {route.id === 'schedule' && <Suspense fallback={<p>Открываем расписание…</p>}><Schedule /></Suspense>}
          {route.id === 'watches' && <Suspense fallback={<p>Открываем наблюдения…</p>}>
            <Watches live={account.account?.mode === 'live'} conversations={decisions.conversations} key={decisions.watches.generation} data={decisions.watches} selected={params.get('id')} />
          </Suspense>}
          {route.id === 'overview' && <Suspense fallback={<p>Открываем обзор…</p>}>
            <Overview key={runScope} pending={decisions.pending.length} available={working} />
          </Suspense>}
          {route.id === 'activity' && <Suspense fallback={<p>Загружаем активность…</p>}>
            <Activity key={runScope} available={working} />
          </Suspense>}
          {route.id === 'processes' && workflow && test && <Suspense fallback={<p>Открываем отчёт…</p>}>
            <WorkflowReportPage key={hash} id={workflow} test={test} revision={Number(params.get('revision'))} />
          </Suspense>}
          {route.id === 'processes' && workflow && !test && <Suspense fallback={<p>Открываем схему…</p>}>{workflow === 'mail-digest' && params.get('template') === '1' ? <MailPage key={runScope} run={params.get('run')} /> :
            <WorkflowPage scope={runScope} key={workflow + ':' + params.get('run') + (params.has('run')?runScope:'')} id={workflow} run={params.get('run')} live={account.account?.mode === 'live'} />}</Suspense>}
          {route.id === 'processes' && !workflow && <Suspense fallback={<p>Открываем процессы…</p>}>
            <Processes conversations={decisions.conversations} key={runScope} selected={params.get('run') ?? undefined} log={params.get('tab') === 'log'}
              step={params.get('step') ?? undefined} replay={account.account?.mode === 'replay'} live={account.account?.mode === 'live'} />
          </Suspense>}
          {route.id === 'logs' && <Suspense fallback={<p>Открываем журнал…</p>}>
            <Logs key={hash+runScope} thread={thread} session={params.get('session') ?? undefined}
              sequence={Number(params.get('seq')) || undefined} />
          </Suspense>}
          {route.id === 'memory' && <Suspense fallback={<p>Читаем память…</p>}>
            <Memory processes={params.get('tab') === 'processes' || params.has('id')} target={params.get('id')}>
              <Settings {...preferences} account={account.account} initial="memory" />
            </Memory>
          </Suspense>}
          {(route.id === 'settings' || route.id === 'agents' || route.id === 'repos') &&
            <Suspense fallback={<p>Загружаем настройки…</p>}>
              <Settings {...preferences} key={params.get('group') ?? ''} start={sectionId(params.get('group'))} channels={decisions.conversations} account={account.account} initial={route.id === 'settings' ? undefined : route.id} />
            </Suspense>}
          {route.id === 'chat' && <Suspense fallback={<p>Открываем чат…</p>}><Chat {...account} /></Suspense>}
          {(route.id === 'connections' || route.id === 'browser') && <Suspense fallback={<p>Проверяем подключения…</p>}>
            {route.id === 'connections' ? <Connections {...account} channels={decisions.conversations} /> : <BrowserReadiness {...account} />}
          </Suspense>}
          </SectionBoundary>
        </div>
      </main>
    </>
  )
}
