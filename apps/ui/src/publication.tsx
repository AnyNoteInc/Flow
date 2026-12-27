import { useEffect, useState } from 'react'
import { Button, Chip } from '@flow/design-system'
import { dailyMailId, readsMailbox, ruleText, subjectText, usesLogin, type PublicationCard, type WorkflowActor } from '@flow/shared'
import { Check } from './icons'
import { paceText } from './observation-text'
import { workflowLink } from './routes'
import { profileText, stepNames, TestReport } from './workflow-test'
import { roleNames } from './setting-groups'
import { triggerText } from './trigger-text'
import { termText } from './wait-fields'

const titles = { publish: 'Публикация', unpublish: 'Снятие с публикации', archive: 'Архивация' }
const choices = { publish: 'Опубликовать', unpublish: 'Снять с публикации', archive: 'В архив' }
const statuses = { pending: 'Нужно решение', approved: 'Одобрено', rejected: 'Отклонено', expired: 'Устарело' }
const hints = {
  publish: 'После публикации процесс запускается так, как указано ниже. Отправки и другие необратимые действия по-прежнему ждут вашего решения.',
  unpublish: 'Новые запуски прекратятся. Черновик и история останутся.',
  archive: 'Процесс уйдёт в архив: запустить или изменить его больше нельзя, прогоны и версии останутся.',
}
const done = { publish: 'Решение принято. Процесс публикуется.', unpublish: 'Решение принято. Процесс снимается с публикации.', archive: 'Решение принято. Процесс уходит в архив.' }

function actor({ by, tool }: WorkflowActor) {
  return { user: 'Вы', thread: 'Codex', file: 'Из файла', system: 'Система' }[by] + (tool === 'rights' ? ' · изменились права' : '')
}

const mailboxes = { apple: 'Apple Mail', okno: 'Exchange через okno' }
const signins = { saved: 'Вход, сохранённый во встроенном браузере', account: 'Служебная запись', person: 'Входите вы сами, каждый раз' }

/** The blocks of the version under the names the person gave them. Until it is read, the agents of the card. */
function useStepNames({ workflowId: id, version: { revision }, agents }: PublicationCard['content']) {
  const [names, setNames] = useState<ReadonlyMap<string, string>>()
  useEffect(() => {
    let active = true
    window.flow?.workflows.version({ id, revision }).then(item => { if (active) setNames(stepNames(item.graph)) }, () => { /* The card has the names of its agents. */ })
    return () => { active = false }
  }, [id, revision])
  return names ?? stepNames({ nodes: agents })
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
      onResult(result.status === 'approved' ? done[content.action] :
        result.status === 'expired' ? 'Карточка устарела: процесс с тех пор изменился. Откройте его и запросите решение снова.' : 'Запрос отклонён, процесс остался как был.')
    } catch { setError(true) } finally { setBusy(false) }
  }
  const names = useStepNames(content)
  const mailbox = readsMailbox(content) ? content.mailbox ?? (content.connections.includes('okno') ? 'okno' : 'apple') : undefined
  const { browser, trigger, wait } = content
  const facts: [string, string | undefined][] = [
    ['Проект', content.project], ['Запуск', triggerText(trigger)],
    ['Читает почту', mailbox && mailboxes[mailbox]],
    ['Сайт', browser?.url], ['Задача на сайте', browser?.task], ['Вход на сайт', browser && signins[browser.signin]],
    ['Следит за', wait && subjectText(wait.subject)], ['Вход при чтении', wait && usesLogin(wait.subject) ? 'Ваш, из встроенного браузера' : undefined],
    ['Когда продолжит', wait && ruleText(wait.rule)], ['Проверяет', wait && paceText(wait.everyMinutes) + ', не дольше ' + termText(wait.timeoutMinutes)],
    ['Серверы MCP', [...new Set(content.agents.flatMap(node => node.parameters.servers ?? []))].join(', ')],
    ['Подключения', mailbox ? undefined : content.connections.join(', ')],
    ['Репозитории', content.repositories.join(', ')],
    ['Память Codex', content.memory === undefined ? undefined : content.memory ? 'Агенты помнят прошлые прогоны' : 'Не используется'],
    ['Каналы', content.channels.map(value => '#' + value).join(', ')],
  ]
  return <article className="decision-card publication" data-current={pending} aria-label={titles[content.action] + ' · ' + content.name}>
    <header className="decision-source">
      <Chip>{titles[content.action]}</Chip><span>Процесс</span>
      {!pending && <Chip>{statuses[status]}</Chip>}
      <time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString('ru-RU')}</time>
    </header>
    <h2>{content.name}</h2>
    <p className="decision-hint">{hints[content.action]}{content.action === 'publish' && mailbox && <> Codex будет получать{' '}
      {mailbox === 'okno' ? 'темы и фрагменты прочитанных писем из Exchange.' : 'данные из видимых строк списка в Apple Mail.'}</>}
      {content.action !== 'publish' && content.workflowId === dailyMailId && ' Сохранённые сводки останутся в памяти процессов.'}</p>
    <div className="publication-details">
      <dl>{facts.map(([label, value]) => value && <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      {content.agents.map(node => {
        const profile = content.profiles?.find(item => item.id === node.id)
        return <details key={node.id}>
          <summary>{node.name} · {roleNames[node.parameters.role]}{profile ? ' · ' + profileText(profile) : node.parameters.model !== 'default' && ' · ' + node.parameters.model}</summary><p>{node.parameters.prompt}</p>
        </details>
      })}
      {!!content.routes?.length && <details><summary>Правила событий</summary>
        <ul>{content.routes.map((route, index) => <li key={index}>{route}</li>)}</ul></details>}
      {/* What a process may do with the mailbox is said there, and the person agrees to it here. */}
      <details open={content.action === 'publish' && !!(content.previous || mailbox)}><summary>Что изменилось</summary>
        <p>{content.previous && content.previous.revision !== content.version.revision && content.action === 'publish' && 'Было · Версия ' + content.previous.revision + ' → '}Версия {content.version.revision}</p>
        {content.changes.length ? <ul>{content.changes.map((line, i) => <li key={i}>{line}</li>)}</ul> : <p>Изменений нет, версия включается снова.</p>}
        <p>Автор: {actor(content.author)}. Запросил: {actor(content.requester)}.</p></details>
    </div>
    {content.report && <TestReport value={content.report} names={names} earlier={content.earlier} />}
    {error && <p role="alert">Не удалось сохранить решение. Обновите «Входящие».</p>}
    <footer>
      {pending && <>
        <Button variant="primary" disabled={busy} onClick={() => void decide('approve')}><Check size={18} />{choices[content.action]}</Button>
        <Button variant="text" disabled={busy} onClick={() => void decide('reject')}>Отклонить</Button>
      </>}
      <a href={workflowLink(content.workflowId)}>Открыть процесс</a>
    </footer>
  </article>
}
