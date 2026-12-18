import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { NoticeKind } from '@flow/shared'
import { Card } from '@flow/design-system'
import { Connections, BrowserReadiness } from './connections'
import { WorkflowReportPage } from './workflow-links'
import { Chat, useAccount } from './chat'
import { Processes } from './engine'
import { Logs } from './logs'
import { Settings, usePreferences } from './settings'
import { Inbox, useInbox } from './inbox'
import { QuickJump, Sidebar } from './navigation'
import { inbox, inboxHistory, messages, resolveRoute, type Route } from './routes'

const Activity = lazy(() => import('./activity').then(module => ({ default: module.Activity })))
const Overview = lazy(() => import('./overview').then(module => ({ default: module.Overview })))
const Watches = lazy(() => import('./watches').then(module => ({ default: module.Watches })))
const Schedule = lazy(() => import('./schedule').then(module => ({ default: module.Schedule })))
const WorkflowPage = lazy(() => import('./workflow-page').then(module => ({ default: module.WorkflowPage })))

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
  return notice && <div className="app-notice" role="status">
    {{ inbox: 'Новое решение во «Входящих»', watch: 'Сработало наблюдение', example: 'Поток · Проверка уведомлений' }[notice]}
  </div>
}

export function App() {
  const preferences = usePreferences()
  const decisions = useInbox()
  const account = useAccount()
  const [compact, setCompact] = useState<boolean>()
  const [narrow, setNarrow] = useState(() => matchMedia('(max-width: 1060px)').matches)
  useEffect(() => {
    const media = matchMedia('(max-width: 1060px)')
    const resize = () => setNarrow(media.matches)
    media.addEventListener('change', resize)
    return () => media.removeEventListener('change', resize)
  }, [])
  const layout = preferences.values?.general.layout
  useEffect(() => setCompact(undefined), [layout])
  const collapsed = compact ?? (layout === 'compact' || (layout !== 'expanded' && narrow))
  const content = useRef<HTMLElement>(null)
  const hash = useSyncExternalStore(subscribe, () => window.location.hash)
  const route: Route = resolveRoute(hash)
  const params = new URLSearchParams(hash.split('?')[1])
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
        <div className="page" key={route.id}>
          <h1>{route === messages || route === inboxHistory ? 'Входящие' : route.label}</h1>
          {(route === inbox || route === messages || route === inboxHistory) &&
            <Inbox key={params.get('item') ?? 'all'} itemId={params.get('item') ?? undefined} tab={route === messages ? 'messages' : route === inboxHistory ? 'history' : 'pending'}
              data={decisions} replay={account.account?.mode === 'replay'} />}
          {route.id === 'schedule' && <Suspense fallback={<p>Открываем расписание…</p>}><Schedule /></Suspense>}
          {route.id === 'watches' && <Suspense fallback={<p>Открываем наблюдения…</p>}>
            <Watches key={decisions.watches.generation} data={decisions.watches} selected={params.get('id')} />
          </Suspense>}
          {route.id === 'overview' && <Suspense fallback={<p>Открываем обзор…</p>}>
            <Overview replay={account.account?.mode === 'replay'} />
          </Suspense>}
          {route.id === 'activity' && <Suspense fallback={<p>Загружаем активность…</p>}>
            <Activity replay={account.account?.mode === 'replay'} />
          </Suspense>}
          {['repos', 'agents'].includes(route.id) &&
            <Card className="empty">
              <div className="empty-art"><route.icon size={48} /></div>
              <h2>Раздел в разработке</h2>
              <p>В этой версии можно настроить подключение Codex, открыть чат или посмотреть журнал.</p>
              <a href="#/chat">Открыть чат</a>
            </Card>}
          {route.id === 'processes' && workflow && test &&
            <WorkflowReportPage key={hash} id={workflow} test={test} revision={Number(params.get('revision'))} />}
          {route.id === 'processes' && workflow && !test && <Suspense fallback={<p>Открываем схему…</p>}><WorkflowPage key={workflow + ':' + params.get('run')} id={workflow} run={params.get('run')} /></Suspense>}
          {route.id === 'processes' && !workflow && <Processes selected={params.get('run') ?? undefined}
            log={params.get('tab') === 'log'} step={params.get('step') ?? undefined} replay={account.account?.mode === 'replay'} />}
          {route.id === 'logs' && <Logs key={hash} thread={thread} session={params.get('session') ?? undefined}
            sequence={Number(params.get('seq')) || undefined} />}
          {route.id === 'settings' && <Settings {...preferences} account={account.account} />}
          {route.id === 'chat' && <Chat {...account} />}
          {route.id === 'connections' && <Connections {...account} />}
          {route.id === 'browser' && <BrowserReadiness {...account} />}
          {route.id === 'memory' && <Settings {...preferences} account={account.account} initial="memory" />}
        </div>
      </main>
    </>
  )
}
