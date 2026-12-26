import { Component, lazy, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Button, Notice } from '@flow/design-system'
import type { BrowserRefusal, NoticeKind } from '@flow/shared'
import { useAccount } from './account'
import { refusals } from './browser-refusals'
import { OpenAddress } from './open-address'
import { usePreferences } from './preferences'
import { Inbox, useInbox } from './inbox'
import { SectionTabs, Sidebar } from './navigation'
import { inbox, inboxHistory, messages, resolveRoute, type Route } from './routes'
import { sectionId } from './setting-groups'
import { DeploymentBanner } from './deployment'

const Chat = lazy(() => import('./chat').then(module => ({ default: module.Chat })))
const Connections = lazy(() => import('./connections').then(module => ({ default: module.Connections })))
const WorkflowReportPage = lazy(() => import('./workflow-links').then(module => ({ default: module.WorkflowReportPage })))
const Memory = lazy(() => import('./process-memory').then(module => ({ default: module.Memory })))
const Settings = lazy(() => import('./settings').then(module => ({ default: module.Settings })))
const Processes = lazy(() => import('./engine').then(module => ({ default: module.Processes })))
const ConfigPanel = lazy(() => import('./config').then(module => ({ default: module.ConfigPanel })))
const Logs = lazy(() => import('./logs').then(module => ({ default: module.Logs })))
const Activity = lazy(() => import('./activity').then(module => ({ default: module.Activity })))
const Overview = lazy(() => import('./overview').then(module => ({ default: module.Overview })))
const RepositoriesScreen = lazy(() => import('./repos-screen').then(module => ({ default: module.RepositoriesScreen })))
const SkillsTab = lazy(() => import('./skills-tab').then(module => ({ default: module.SkillsTab })))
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
    return <Notice kind="error" action={<Button variant="text" onClick={() => window.location.reload()}>Повторить</Button>}>Не удалось открыть раздел.</Notice>
  }
}

function subscribe(listener: () => void) {
  window.addEventListener('hashchange', listener)
  return () => window.removeEventListener('hashchange', listener)
}

/** What is worth a word on any screen, for a few seconds. `refused` says why a link of a text did not open. */
function Toast({ refused }: { refused?: { reason: BrowserRefusal } }) {
  const [notice, show] = useState<{ kind: 'info' | 'warning'; text: string }>()
  const timer = useRef<number>(undefined)
  const say = useCallback((kind: 'info' | 'warning', text: string, time: number) => {
    clearTimeout(timer.current)
    show({ kind, text })
    timer.current = window.setTimeout(() => show(undefined), time)
  }, [])
  useEffect(() => {
    const stop = window.flow?.on('settings.notice', (kind: NoticeKind) => say('info', notices[kind], 4000))
    return () => { stop?.(); clearTimeout(timer.current) }
  }, [say])
  useEffect(() => { if (refused) say('warning', refusals[refused.reason], 8000) }, [refused, say])
  const element = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const popover = element.current
    if (popover && !popover.matches(':popover-open')) popover.showPopover()
  }, [notice])
  return notice && <div ref={element} className="app-notice" popover="manual"><Notice kind={notice.kind}>{notice.text}</Notice></div>
}

const notices: Record<NoticeKind, string> = {
  inbox: 'Новое решение во «Входящих»', watch: 'Сработало наблюдение', update: 'Доступна новая версия «Потока»', example: 'Поток · Проверка уведомлений',
}

// Settings groups that have a place of their own in the menu.
const standalone: Record<string, 'agents' | 'mcp' | undefined> = { extensions: 'agents', 'extensions/mcp': 'mcp' }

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
  // S8-02: a link of an answer or a note opens in the built-in browser beside the chat.
  const [browsing, setBrowsing] = useState(false)
  const [refused, setRefused] = useState<{ reason: BrowserRefusal }>()
  const openAddress = useCallback((address: string) => {
    window.flow?.browser.open({ address, link: true }).then(({ refused: reason }) => {
      if (reason) return setRefused({ reason })
      setBrowsing(true)
      if (resolveRoute(window.location.hash).id !== 'overview') window.location.hash = '#/overview'
    }, () => setRefused({ reason: 'address' }))
  }, [])
  useEffect(() => {
    document.title = `${route.label} · Поток`
    content.current?.scrollTo(0, 0)
  }, [route, hash])

  return (
    <OpenAddress value={openAddress}>
      <Sidebar route={route} count={decisions.pending.length} collapsed={collapsed} toggle={() => setCompact(!collapsed)}
        account={account.account} shortcuts={preferences.values?.general.shortcuts} />
      <main ref={content}>
        <Toast refused={refused} />
        <DeploymentBanner />
        <div className="page" key={(route.parent ?? route).id}>
          {!(route.id === 'processes' && workflow && !test) &&
            <h1>{(route.parent ?? route).label}</h1>}
          {!workflow && !params.has('run') && <SectionTabs route={route} />}
          {/* A new tab gets new content, while the tabs themselves stay and keep the keyboard focus. */}
          <SectionBoundary key={route.id}>
          {(route === inbox || route === messages || route === inboxHistory) &&
            <Inbox key={route === messages ? 'messages' : params.get('item') ?? 'all'} itemId={params.get('item') ?? undefined} tab={route === messages ? 'messages' : route === inboxHistory ? 'history' : 'pending'}
              data={decisions} replay={account.account?.mode === 'replay'} />}
          {route.id === 'processes/schedule' && <Suspense fallback={<p>Открываем расписание…</p>}><Schedule /></Suspense>}
          {route.id === 'watches' && <Suspense fallback={<p>Открываем наблюдения…</p>}>
            <Watches live={account.account?.mode === 'live'} conversations={decisions.conversations} key={decisions.watches.generation} data={decisions.watches} selected={params.get('id')} />
          </Suspense>}
          {route.id === 'overview' && <Suspense fallback={<p>Открываем чат…</p>}><Chat {...account} pending={decisions.pending.length} browser={browsing} browserShown={() => setBrowsing(false)} /></Suspense>}
          {route.id === 'processes/runs' && <Suspense fallback={<p>Открываем прогоны…</p>}>
            <Overview key={runScope} pending={decisions.pending.length} available={working} />
            <Processes history conversations={decisions.conversations} replay={account.account?.mode === 'replay'} live={account.account?.mode === 'live'} />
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
          {route.id === 'repos' && <Suspense fallback={<p>Читаем репозитории…</p>}>
            <RepositoriesScreen registry={<Settings {...preferences} key="repos" channels={decisions.conversations} account={account.account} initial="repos" />} />
          </Suspense>}
          {(route.id === 'settings' || route.id === 'extensions' || route.id === 'extensions/mcp') &&
            <Suspense fallback={<p>Загружаем настройки…</p>}>
              <Settings {...preferences} key={route.id + (params.get('group') ?? '')} start={sectionId(params.get('group'))} channels={decisions.conversations} account={account.account} initial={standalone[route.id]} />
              {route.id === 'extensions' && <ConfigPanel />}
            </Suspense>}
          {route.id === 'extensions/skills' && <Suspense fallback={<p>Загружаем скиллы…</p>}>
            <SkillsTab account={account.account} />
          </Suspense>}
          {route.id === 'extensions/connections' && <Suspense fallback={<p>Проверяем подключения…</p>}>
            <Connections {...account} channels={decisions.conversations} />
          </Suspense>}
          </SectionBoundary>
        </div>
      </main>
    </OpenAddress>
  )
}
