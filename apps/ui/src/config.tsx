import { useEffect, useState } from 'react'
import { ArrowRight, CircleAlert, CircleCheck, Clock, FolderOpen } from './icons'
import { Button, Card, Chip } from '@flow/design-system'
import type { ConfigReport, FlowApi } from '@flow/shared'

declare global {
  interface Window {
    flow?: FlowApi
  }
}

type Result = ConfigReport | 'loading' | 'error'
type ReportSource = {
  on(event: 'config.changed', receive: (report: ConfigReport) => void): () => void
  config: Pick<FlowApi['config'], 'report'>
}

// Subscribe first. A response to the initial query may arrive after a newer change.
export function observeConfig(api: ReportSource, publish: (result: Result) => void) {
  let acceptInitial = true
  const stop = api.on('config.changed', report => {
    acceptInitial = false
    publish(report)
  })
  api.config.report().then(
    report => { if (acceptInitial) publish(report) },
    () => { if (acceptInitial) publish('error') },
  )
  return () => {
    acceptInitial = false
    stop()
  }
}

function OpenFolder({ api }: { api: FlowApi }) {
  const [state, setState] = useState<'ready' | 'opening' | 'error'>('ready')
  const open = async () => {
    setState('opening')
    try {
      await api.config.openFolder()
      setState('ready')
    } catch {
      setState('error')
    }
  }

  return (
    <div className="open-folder">
      <Button onClick={open} disabled={state === 'opening'}>
        <FolderOpen size={18} aria-hidden="true" />Открыть папку
      </Button>
      {state === 'error' && <p role="alert">Не удалось открыть папку</p>}
    </div>
  )
}

export function Report({ report, summary }: { report: ConfigReport; summary: boolean }) {
  const file = (path: string): { path: string; line?: number; message?: string } => ({ path })
  const groups = [
    { name: 'Загружено', icon: CircleCheck, tone: 'success', entries: report.loaded.map(file) },
    { name: 'Ждут подтверждения', icon: Clock, tone: 'warning', entries: report.pending.map(file) },
    { name: 'Ошибки', icon: CircleAlert, tone: 'error', entries: report.errors },
  ]

  return (
    <div className="report" aria-live="polite">
      {groups.map(group => (
        <div key={group.tone}>
          <div className="report-row">
            <group.icon size={17} data-tone={group.entries.length ? group.tone : undefined} aria-hidden="true" />
            {group.name}
            <Chip>{group.entries.length}</Chip>
          </div>
          {!summary && group.entries.length > 0 && (
            <ul>
              {group.entries.map((entry, index) => (
                <li key={index}>
                  <code>{entry.path}</code>
                  {entry.line && ` · строка ${entry.line}`}
                  {entry.message && <p>{entry.message}</p>}
                </li>
              ))}
            </ul>
          )}
        </div>
      ))}
    </div>
  )
}

export function ConfigPanel({ summary = false }: { summary?: boolean }) {
  const api = window.flow
  const [result, setResult] = useState<Result>('loading')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (api) return observeConfig(api, setResult)
  }, [api, attempt])

  // Beside the Inbox the files are named only when they need the person.
  if (summary && (!api || result === 'loading' || typeof result === 'object' && !result.pending.length && !result.errors.length)) return null
  return (
    <Card className="config">
      <header>
        <h2>{summary ? 'Файлы настроек' : 'Папка пользователя'}</h2>
        {!summary && api && <OpenFolder api={api} />}
      </header>
      {!api ? (
        <p>Файлы настроек доступны в настольном приложении «Поток».</p>
      ) : result === 'loading' ? (
        <p role="status">Проверяем файлы…</p>
      ) : result === 'error' ? (
        <div>
          <p role="alert">Не удалось получить список файлов</p>
          <Button onClick={() => {
            setResult('loading')
            setAttempt(attempt + 1)
          }}>Повторить</Button>
        </div>
      ) : (
        <Report report={result} summary={summary} />
      )}
      {summary && (
        <a href="#/extensions">Показать файлы <ArrowRight size={16} aria-hidden="true" /></a>
      )}
    </Card>
  )
}
