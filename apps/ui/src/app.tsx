import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Card } from '@flow/design-system'
import { Connections, BrowserReadiness } from './connections'
import { Chat, useAccount } from './chat'
import { Processes } from './engine'
import { Logs } from './logs'
import { Settings, usePreferences } from './settings'
import { ConfigPanel } from './config'
import { QuickJump, Sidebar } from './navigation'
import { inbox, messages, resolveRoute, type Route } from './routes'

function subscribe(listener: () => void) {
  window.addEventListener('hashchange', listener)
  return () => window.removeEventListener('hashchange', listener)
}

function Inbox({ route }: { route: typeof inbox | typeof messages }) {
  const isMessages = route === messages

  return (
    <div className="inbox">
      <Card className="inbox-queue">
        <nav aria-label="Входящие">
          <a href="#/inbox" aria-current={!isMessages ? 'page' : undefined}>Нужно ваше решение</a>
          <a href="#/inbox/messages" aria-current={isMessages ? 'page' : undefined}>Сообщения</a>
        </nav>
        <div className="empty">
          <div className="empty-art"><route.icon size={48} filled /></div>
          <h2>{isMessages ? 'Новых сообщений нет' : 'Нет запросов на одобрение'}</h2>
          <p>{isMessages
            ? 'Здесь появятся письма и сообщения из Telegram и Mattermost.'
            : 'Здесь появятся изменения кода и черновики ответов, которые нужно проверить.'}</p>
        </div>
      </Card>
      <ConfigPanel summary />
    </div>
  )
}

export function App() {
  const preferences = usePreferences()
  const account = useAccount()
  const [compact, setCompact] = useState<boolean>()
  const [narrow, setNarrow] = useState(() => matchMedia('(max-width: 1060px)').matches)
  useEffect(() => {
    const media = matchMedia('(max-width: 1060px)')
    const resize = () => setNarrow(media.matches)
    media.addEventListener('change', resize)
    return () => media.removeEventListener('change', resize)
  }, [])
  const content = useRef<HTMLElement>(null)
  const route: Route = useSyncExternalStore(subscribe, () => resolveRoute(window.location.hash))
  useEffect(() => {
    document.title = `${route.label} · Поток`
    content.current?.scrollTo(0, 0)
  }, [route])

  return (
    <>
      <Sidebar route={route} collapsed={compact ?? narrow} toggle={() => setCompact(!(compact ?? narrow))} />
      <main ref={content}>
        <QuickJump account={account.account} />
        <div className="page" key={route.id}>
          <h1>{route === messages ? 'Входящие' : route.label}</h1>
          {(route === inbox || route === messages) && <Inbox route={route} />}
          {['overview', 'schedule', 'watches', 'activity', 'repos', 'agents'].includes(route.id) &&
            <Card className="empty">
              <div className="empty-art"><route.icon size={48} /></div>
              <h2>Раздел в разработке</h2>
              <p>В этой версии можно настроить подключение Codex, открыть чат или посмотреть журнал.</p>
              <a href="#/chat">Открыть чат</a>
            </Card>}
          {route.id === 'processes' && <Processes replay={account.account?.mode === 'replay'} />}
          {route.id === 'logs' && <Logs />}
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
