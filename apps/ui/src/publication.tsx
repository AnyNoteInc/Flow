import { useState } from 'react'
import { Button, Chip } from '@flow/design-system'
import {
  dailyMailId, isExchangeMail, readsMailbox, sameRevision, type PublicationCard, type PublishInput, type WorkflowActor, type WorkflowRecord, type WorkflowTestReport,
} from '@flow/shared'
import { Check, Inbox as InboxIcon } from './icons'
import { workflowLink } from './routes'
import { TestReport } from './workflow-test'
import { channelNames } from './comm-data'
import { triggerText } from './trigger-text'
import { blockTexts } from './workflow-status'

const titles = { publish: 'Публикация', unpublish: 'Снятие с публикации', archive: 'Архивация' }
const choices = { publish: 'Опубликовать', unpublish: 'Снять с публикации', archive: 'В архив' }
const statuses = { pending: 'Нужно решение', approved: 'Одобрено', rejected: 'Отклонено', expired: 'Устарело' }
const roles = { analyst: 'Аналитик', developer: 'Разработчик', reviewer: 'Ревьюер' }

function actor({ by, tool }: WorkflowActor) {
  return { user: 'Вы', thread: 'Codex', file: 'Из файла', system: 'Система' }[by] + ' · ' + (tool === 'rights' ? 'изменились права' : tool)
}

export function PublicationRequest({ record, report, dirty }: {
  record: WorkflowRecord; report: WorkflowTestReport | null; dirty: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const { draft, applied, published } = record
  if (dirty || record.deployment === 'applying' || record.conflict || record.damagedDraft || applied?.status === 'archived') return null
  const publish = draft && report && report.id === record.id && sameRevision(draft, report.version) &&
    (applied?.status !== 'active' || (record.deployment === 'blocked' && record.blocked !== 'rights') || !sameRevision(draft, applied))
  if (!publish && !published) return null
  async function request(action: PublishInput['action']) {
    if (!window.flow || busy) return
    const selected = action === 'publish' ? draft : published
    if (!selected) return
    const { digest, revision } = selected
    setBusy(true); setError(false)
    try {
      const { id } = await window.flow.workflows.requestPublication({ id: record.id, action, version: { revision, digest } })
      window.location.hash = '#/inbox?item=' + id
    } catch { setError(true) } finally { setBusy(false) }
  }
  return <section className="workflow-actions" aria-label="Согласование процесса">
    {publish && <Button variant="primary" disabled={busy} onClick={() => void request('publish')}>
      <InboxIcon size={18} />На согласование</Button>}
    {applied?.status === 'active' && <Button disabled={busy} onClick={() => void request('unpublish')}>Запросить снятие</Button>}
    {published && <Button variant="text" disabled={busy} onClick={() => void request('archive')}>Запросить архивацию</Button>}
    {error && <p role="alert">Карточка не создана. Проверьте текущую версию и отчёт.
      {record.id === dailyMailId && <> Проверьте также <a href="#/extensions/connections">вход в ChatGPT</a> и{' '}
        {draft && isExchangeMail(draft.graph)
          ? <a href="#/extensions/mcp">настройки сервера okno</a>
          : <a href="#/settings?group=computerUse">разрешение на Computer Use</a>}.</>}</p>}
  </section>
}

export function Publication({ item, onResult }: { item: PublicationCard; onResult: (message: string) => void }) {
  const { content, id, digest, version, status } = item
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const pending = status === 'pending'
  async function decide(decision: 'approve' | 'reject') {
    if (!window.flow || busy || !pending) return
    setBusy(true); setError(false)
    try {
      const result = await window.flow.inbox.decidePublication({ id, digest, version, decision })
      onResult(result.status === 'approved' ? 'Решение принято. Проверьте состояние процесса на схеме.' :
        result.status === 'expired' ? 'Карточка устарела. Откройте актуальную схему.' : 'Запрос отклонён. Черновик сохранён.')
    } catch { setError(true) } finally { setBusy(false) }
  }
  return <article className="decision-card publication" data-current={pending} aria-label={titles[content.action] + ' · ' + content.name}>
    <header className="decision-source">
      <Chip>{titles[content.action]}</Chip><span>{content.project} · {content.workflowId}</span>
      {!pending && <Chip>{statuses[status]}</Chip>}
      <time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString('ru-RU')}</time>
    </header>
    <h2>{content.name}</h2>
    <p>{content.previous && content.action === 'publish' && 'Было · Версия ' + content.previous.revision + ' → '}
      Версия {content.version.revision} · {triggerText(content.trigger)}</p>
    <div className="publication-details">
      <strong>Изменения</strong>
      {content.changes.length ? <ul>{content.changes.map((line, i) => <li key={i}>{line}</li>)}</ul> : <p>Повторная активация</p>}
      <dl>{[
        ['Автор', actor(content.author)], ['Инициатор', actor(content.requester)],
        ['Подключения', content.connections.join(', ')], ['Каналы', content.channels.map(value => content.trigger.kind === 'message' && value === content.trigger.source ?
          channelNames[content.trigger.source] : '#' + value).join(', ')],
        ['Внешние адреса', content.addresses.join(', ')], ['Репозитории', content.repositories.join(', ')],
        ['Узлы Code', content.codeNodes.join(', ')],
      ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value || 'Нет'}</dd></div>)}</dl>
      {!!content.routes?.length && <details><summary>Правила событий</summary>
        <ul>{content.routes.map((route, index) => <li key={index}>{route}</li>)}</ul></details>}
      {content.agents.map(node => <details key={node.id}>
        <summary>{roles[node.parameters.role]} · {node.parameters.model}</summary><p>{node.parameters.prompt}</p>
      </details>)}
    </div>
    {content.report && <TestReport value={content.report} fromMessage={content.trigger.kind === 'message'} />}
    <p className="decision-hint">{readsMailbox(content)
      ? content.action === 'publish' ? <>Проверка использовала вымышленное письмо. После публикации Codex получит{' '}
        {content.mailbox === 'okno' || content.connections.includes('okno') ? 'темы и фрагменты прочитанных писем из Exchange через okno.' :
          'данные из видимых строк списка в Apple Mail.'}</>
        : 'Новые запуски прекратятся.' + (content.workflowId === dailyMailId ? ' Уже сохранённые сводки останутся в памяти процессов.' : '')
      : 'Проверка прошла на учебных данных. Публикация не меняет права доступа и сама ничего не отправляет.'}</p>
    {error && <p role="alert">Не удалось сохранить решение. Обновите «Входящие».</p>}
    <footer>
      {pending && <>
        <Button variant="primary" disabled={busy} onClick={() => void decide('approve')}><Check size={18} />{choices[content.action]}</Button>
        <Button variant="text" disabled={busy} onClick={() => void decide('reject')}>Отклонить</Button>
      </>}
      <a href={workflowLink(content.workflowId)}>Открыть схему</a>
    </footer>
  </article>
}


export function Deployment({ record, disabled }: { record: WorkflowRecord; disabled: boolean }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const { applied, published, deployment } = record
  if (record.conflict && deployment !== 'failed' && deployment !== 'applying') return null
  async function act(what: 'start' | 'retry' | 'renew') {
    if (busy || disabled || !window.flow) return
    setBusy(true); setError(false)
    try {
      if (what === 'retry') await window.flow.workflows.retryDeployment(record.id)
      else if (published) {
        const version = { digest: published.digest, revision: published.revision }
        if (what === 'renew') {
          const card = await window.flow.workflows.requestPublication({ id: record.id, action: 'publish', version })
          window.location.hash = '#/inbox?item=' + card.id
        } else {
          const result = await window.flow.runs.start({ workflowId: record.id, version })
          window.location.hash = '#/processes?run=' + result.runId
        }
      }
    } catch { setError(true) } finally { setBusy(false) }
  }
  return <div className="workflow-actions">
    {deployment === 'applying' ? <Chip role="status">Применяем решение…</Chip> :
      deployment === 'failed' ? <>
        <p role="alert">Не удалось применить решение в n8n. Повторите после завершения активных прогонов.</p>
        <Button onClick={() => void act('retry')} disabled={busy || disabled}>Повторить применение</Button>
      </> : deployment === 'blocked' ? <>
        <p role="alert">{blockTexts[record.blocked ?? 'decision']}</p>
        {record.blocked === 'rights' && published && <Button variant="primary" disabled={busy || disabled}
          onClick={() => void act('renew')}>Подтвердить ещё раз</Button>}
      </> :
        applied?.status === 'archived' ? <Chip>В архиве</Chip> :
          applied?.status === 'inactive' ? <Chip>Снят с публикации</Chip> :
            published && applied?.status === 'active' && (deployment === 'ready' ? <>
              <Chip>Активна версия {published.revision}</Chip>
              {record.id === dailyMailId && <span>{isExchangeMail(published.graph) ? 'Exchange через okno' : 'Apple Mail'}</span>}
              {published.graph.trigger.kind === 'message' ? <>
                <span>Запуск по новому сообщению · {channelNames[published.graph.trigger.source]}</span>
                <a className="run-link" href="#/inbox/messages">Открыть сообщения</a>
              </> : <Button variant="primary" disabled={busy || disabled} onClick={() => void act('start')}>
                Запустить версию {published.revision}</Button>}
            </> : <Chip>Ожидаем подключения n8n</Chip>)}
    {error && <p role="alert">Не удалось выполнить действие. Проверьте актуальную версию.</p>}
  </div>
}
