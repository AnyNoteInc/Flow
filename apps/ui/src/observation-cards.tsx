import { useContext, useState } from 'react'
import { Button } from '@flow/design-system'
import { subjectLink, subjectText, usesLogin, type ObservationSubject, type ObservedCard, type ObservedOperation, type WatchDecision, type WatchProposalCard } from '@flow/shared'
import { observedKinds, paceText, shortDate, whenText } from './observation-text'
import { OpenAddress } from './open-address'
import { workflowLink } from './routes'

/** What is followed, in full: a web address opens in the built-in browser. */
export function ObservedAddress({ kind, shown, link, login }: { kind: ObservationSubject['kind']; shown: string; link?: string; login?: boolean }) {
  const openAddress = useContext(OpenAddress)
  return <p className="observe-address">{observedKinds[kind]} · {link && openAddress ?
    <a href={link} onClick={event => { event.preventDefault(); openAddress(link) }}>{shown}</a> : shown}{login && ' · с вашим входом'}</p>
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
      <span>{hit.kind === 'removed' ? 'Наблюдения' : hit.trouble ? 'Наблюдение не читается' : hit.expired ? 'Срок наблюдения истёк' : 'Наблюдение сработало'}</span>
      <time dateTime={hit.at}>{shortDate(hit.at)}</time>
    </header>
    <h2>{hit.title}</h2>
    {hit.summary.split('\n').filter(line => line !== hit.title).map((line, index) => <p key={index}>{line}</p>)}
    {hit.kind === 'removed' ? <p>{hit.shown}</p> : <ObservedAddress kind={hit.kind} shown={hit.shown} link={hit.link} />}
    {hit.action.kind === 'run' && <p>Запустить процесс «{hit.action.id}», версия {hit.action.version.revision}? {hit.kind === 'repository' ?
      'Он получит название наблюдения и прочитанные факты. Если код репозитория не покидает компьютер, процесс узнает только, что изменение было.' : 'Он получит название наблюдения и прочитанные факты.'}</p>}
    {item.status !== 'pending' && <p>{outcome[item.status]}</p>}
    {error && <p role="alert">Состояние изменилось. Проверьте актуальную карточку.</p>}
    <footer>
      {item.status === 'pending' && (launch ? <>
        <Button variant="primary" disabled={busy} onClick={() => void decide('approve')}>Разрешить запуск</Button>
        <Button variant="text" disabled={busy} onClick={() => void decide('reject')}>Отклонить</Button>
      </> : <Button disabled={busy} onClick={() => void decide('read')}>Прочитано</Button>)}
      {item.status === 'applying' && <Button disabled={busy} onClick={() => void decide('retry')}>Повторить применение</Button>}
      {item.status === 'approved' && launch && hit.action.kind === 'run' && <a href={workflowLink(hit.action.id, launch.runId)}>Открыть прогон</a>}
      <a href={'#/watches?id=' + hit.watchId}>{hit.kind === 'removed' ? 'Открыть наблюдения' : 'Открыть наблюдение'}</a>
    </footer>
  </article>
}

export function ObservedProposalCard({ generation, item, operation, onResult }: {
  generation: number; item: WatchProposalCard; operation: ObservedOperation; onResult: (text: string) => void
}) {
  const [busy, wait] = useState(false)
  const [error, fail] = useState(false)
  const { id, version, digest } = item
  const title = { create: 'Новое наблюдение', update: 'Изменить наблюдение', cancel: 'Снять наблюдение' }[operation.op]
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
    <header className="decision-source"><span>{title}</span><time dateTime={item.createdAt}>{shortDate(item.createdAt)}</time></header>
    <h2>{input.title}</h2>
    <ObservedAddress kind={input.subject.kind} shown={subjectText(input.subject)} link={subjectLink(input.subject)} />
    <p>Когда сообщить: {whenText(input.rule)}{input.repeat && ', каждый раз'}.</p>
    <p>Читать {paceText(input.everyMinutes)}{input.expiresAt ? ', до ' + shortDate(input.expiresAt) : ''}.</p>
    {operation.op !== 'cancel' && usesLogin(input.subject) && <p>При каждой проверке «Поток» откроет этот адрес с вашим входом. Прочитанное сможет увидеть и чат, который это предложил.</p>}
    {input.rule.kind === 'words' && <p>После каждого изменения прочитанный текст получит Codex.</p>}
    {input.action.kind === 'run' && <p>На карточке предложить процесс «{input.action.id}», версия {input.action.version.revision}.</p>}
    {error && <p role="alert">Не удалось применить решение. Обновите карточку.</p>}
    {item.status === 'pending' ? <footer>
      <Button disabled={busy} variant="primary" onClick={() => void decide('approve')}>{{ create: 'Следить', update: 'Изменить', cancel: 'Снять' }[operation.op]}</Button>
      <Button variant="text" disabled={busy} onClick={() => void decide('reject')}>Отклонить</Button>
    </footer> : <p>{item.status === 'approved' ? 'Согласовано' : item.status === 'expired' ? 'Устарело' : 'Отклонено'}</p>}
  </article>
}
