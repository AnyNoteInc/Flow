import { useState } from 'react'
import { Button, Chip } from '@flow/design-system'
import {
  ruleText, subjectText, usesLogin, type ObservationTrouble, type ObservationView, type ObservedCard, type ObservedOperation, type WatchDecision, type WatchProposalCard,
} from '@flow/shared'
import { Eye } from './icons'
import { workflowLink } from './routes'
import { watchDate, watchLabels } from './watch-data'

export const observedKinds: Record<ObservedCard['hit']['kind'], string> = {
  page: 'Страница', github: 'GitHub', gitlab: 'GitLab', jira: 'Jira', grafana: 'Grafana', tool: 'Инструмент MCP', path: 'Файлы',
  repository: 'Репозиторий', app: 'Приложение', removed: 'Наблюдения',
}
export const troubleLabels: Record<ObservationTrouble, string> = {
  signin: 'Нужен вход', access: 'Нет доступа', offline: 'Нет связи', quota: 'Сервер просит подождать', gone: 'Не найдено',
  unsupported: 'Не читается', check: 'Не с чем сравнить', budget: 'Проверки на сегодня закончились',
}
const outcome = { pending: 'Новая карточка', read: 'Прочитано', approved: 'Запуск принят', rejected: 'Запуск отклонён', expired: 'Больше не действует', applying: 'Ожидает запуска' }

export function ObservedHitCard({ item, generation, onResult }: { item: ObservedCard; generation: number; onResult: (text: string) => void }) {
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState(false)
  const { id, version, digest, hit, launch } = item
  async function decide(decision: WatchDecision['decision']) {
    if (busy || !window.flow) return
    setBusy(true)
    fail(false)
    try { onResult(outcome[(await window.flow.inbox.decideWatch({ generation, input: { id, version, digest, decision } })).status]) }
    catch { fail(true) }
    finally { setBusy(false) }
  }
  return <article className="decision-card" aria-label={'Наблюдение · ' + hit.title}>
    <header className="decision-source">
      <Chip><Eye size={18} />{observedKinds[hit.kind]}</Chip>
      <span>{hit.kind === 'removed' ? 'Закрыто' : hit.trouble ? 'Не удаётся проверить' : hit.expired ? 'Истёк срок' : 'Наблюдение сработало'}</span>
      <time dateTime={hit.at}>{watchDate(hit.at)}</time>
    </header>
    <h2>{hit.title}</h2>
    <p>{hit.shown}</p>
    {hit.summary.split('\n').map((line, index) => <p key={index}>{line}</p>)}
    {hit.action.kind === 'run' && <p>Запрос на запуск · {hit.action.id} · версия {hit.action.version.revision}. Процесс получит название наблюдения и прочитанные факты.</p>}
    {item.status !== 'pending' && <p>{outcome[item.status]}</p>}
    {error && <p role="alert">Состояние изменилось. Проверьте актуальную карточку.</p>}
    <footer>
      {item.status === 'pending' && (launch ? <>
        <Button variant="primary" disabled={busy} onClick={() => void decide('approve')}>Разрешить запуск</Button>
        <Button variant="text" disabled={busy} onClick={() => void decide('reject')}>Отклонить</Button>
      </> : <Button disabled={busy} onClick={() => void decide('read')}>Прочитано</Button>)}
      {item.status === 'applying' && <Button disabled={busy} onClick={() => void decide('retry')}>Повторить применение</Button>}
      {item.status === 'approved' && launch && hit.action.kind === 'run' && <a href={workflowLink(hit.action.id, launch.runId)}>Открыть прогон</a>}
      <a href={'#/watches?id=' + hit.watchId}>Открыть наблюдение</a>
    </footer>
  </article>
}

export function ObservedProposalCard({ generation, item, operation, onResult }: {
  generation: number; item: WatchProposalCard; operation: ObservedOperation; onResult: (text: string) => void
}) {
  const [busy, wait] = useState(false)
  const [error, fail] = useState(false)
  const { id, version, digest } = item
  const title = { create: 'Создать наблюдение', update: 'Изменить наблюдение', cancel: 'Снять наблюдение' }[operation.op]
  const input = operation.op === 'create' ? operation.input : operation.op === 'cancel' ? operation.previous : { ...operation.previous, ...operation.patch }
  async function decide(decision: 'approve' | 'reject') {
    if (busy || !window.flow) return
    wait(true); fail(false)
    try {
      const card = await window.flow.inbox.decideWatchRequest({ generation, input: { id, version, digest, decision } })
      onResult(card.status === 'approved' ? 'Наблюдение обновлено.' : card.status === 'expired' ? 'Предложение устарело.' : 'Предложение отклонено.')
    } catch { fail(true) } finally { wait(false) }
  }
  return <article className="decision-card" aria-label={title + ' · ' + input.title}>
    <header className="decision-source"><Chip>Запрос Codex</Chip>{watchDate(item.createdAt)}</header>
    <h2>{title} · {input.title}</h2>
    <p>{observedKinds[input.subject.kind]} · {subjectText(input.subject)}</p>
    {usesLogin(input.subject) && <p>С вашим входом: «Поток» откроет адрес с вашими сохранёнными данными входа, только для чтения.</p>}
    <p>Когда сообщить: {ruleText(input.rule)}</p>
    {input.rule.kind === 'words' && <p>Прочитанный текст получит Codex.</p>}
    <p>Проверять раз в {input.everyMinutes} мин. · {input.repeat ? 'Каждый раз' : 'Один раз'} · {input.expiresAt ? 'До ' + watchDate(input.expiresAt) : 'Срок по умолчанию'}</p>
    <p>{input.action.kind === 'run' ? 'Запросить запуск процесса · ' + input.action.id + ' · версия ' + input.action.version.revision : 'Уведомить'}</p>
    {error && <p role="alert">Не удалось применить решение. Обновите карточку.</p>}
    {item.status === 'pending' ? <footer>
      <Button disabled={busy} variant="primary" onClick={() => void decide('approve')}>Подтвердить действие</Button>
      <Button disabled={busy} onClick={() => void decide('reject')}>Отклонить</Button>
    </footer> : <p>{item.status === 'approved' ? 'Согласовано' : item.status === 'expired' ? 'Устарело' : 'Отклонено'}</p>}
  </article>
}

export function ObservedRow({ item, busy, onCancel }: { item: ObservationView; busy: boolean; onCancel: () => void }) {
  const active = item.status === 'waiting'
  return <article className="watch-row" aria-label={observedKinds[item.subject.kind] + ' · ' + item.title}>
    <div className="watch-symbol"><Eye size={23} /></div>
    <div className="watch-main">
      <header>
        <span>{observedKinds[item.subject.kind]}</span>
        <Chip data-watch={active ? item.error ?? 'waiting' : item.status}>{active && item.error ? troubleLabels[item.error] : watchLabels[item.status]}</Chip>
      </header>
      <h2>{item.title}</h2>
      <p>{subjectText(item.subject)}</p>
      <p>Когда сообщить: {ruleText(item.rule)}</p>
      {item.last && <p>{item.last.title}</p>}
      <div className="watch-times">
        <span>{item.checkedAt ? 'Проверено ' + watchDate(item.checkedAt) : 'Ждём первую проверку'}</span>
        <span>{item.nextAt ? 'Следующая проверка ' + watchDate(item.nextAt) : 'До ' + watchDate(item.expiresAt)}</span>
      </div>
      <footer>{item.runId && <a href={'#/processes?run=' + item.runId}>Связанный прогон</a>}</footer>
    </div>
    {active && <div className="watch-actions">
      <Button disabled={busy} onClick={onCancel}>{item.creator === 'process' ? 'Снять и остановить прогон' : 'Снять'}</Button>
    </div>}
  </article>
}
