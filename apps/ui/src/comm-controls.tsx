import { useRef, useState } from 'react'
import { Button, Card, Chip } from '@flow/design-system'
import type { CommAccount } from '@flow/shared'
import { MessageRules } from './comm-rules'
import { RefreshCw } from './icons'
import { channelNames, type CommData } from './comm-data'
import './comm-controls.css'

export function ChannelControl({ account, generation, compact = false }: {
  account: CommAccount; generation: number; compact?: boolean
}) {
  const request = useRef(0)
  const [busy,wait] = useState(false)
  const [failed,fail] = useState(false)
  const { channel, connection, enabled, revision, allowReply, state, issue, lastSync } = account
  const personal = account.purpose === 'personal'
  const name = personal ? channelNames[channel] : 'Бот Mattermost'
  const title = channel === 'mail' ? 'почту' : name
  const status = state === 'off' ? 'Отключено' : state === 'unavailable' ? 'Сбой' : state === 'syncing' ?
    'Обновляем…' : allowReply ? 'Подключено' : 'Чтение'
  const action = enabled ? 'Обновить' : 'Подключить'
  async function apply(kind: 'toggle' | 'refresh' | 'access' | 'prepare') {
    if (busy && !(kind === 'toggle' && enabled)) return
    const ticket = ++request.current
    wait(true); fail(false)
    const connect = kind === 'prepare' || kind === 'toggle' ? !enabled : enabled
    try {
      if (kind !== 'refresh') await window.flow!.comms.configure({ generation,access:{
        channel, connection, revision, enabled:connect,
        allowReply:connect && (kind === 'access' ? !allowReply : true),
      } })
      if (ticket === request.current && personal && connect && kind !== 'access' && kind!=='prepare') await window.flow!.comms.refresh({generation,channel})
    } catch { if (request.current === ticket) fail(true) } finally { if (request.current === ticket) wait(false) }
  }
  const disabled = busy || state === 'syncing'
  return <section className="comm-control" data-compact={compact} aria-label={name}>
    <div className="comm-state"><strong>{name}</strong>
      <small data-ready={state==='ready'}>{status}</small></div>
    <div className="comm-meta">
      <p>{account.scope.join(' · ')}</p>
      {account.imported && <p>Шаблон из файла. Доступ ещё не выдан.</p>}
      {enabled && personal && <p>{lastSync ? 'Синхронизация · ' + new Date(lastSync).toLocaleString('ru') : 'Сообщения ещё не загружены'}</p>}
      {enabled && allowReply && <p>{personal ? 'Чтение и ответ после одобрения' : 'Только отправка после одобрения'}</p>}
    </div>
    <div className="comm-connection">
      {(!enabled || personal) && <Button variant={enabled ? 'text' : 'tonal'} disabled={disabled}
        aria-label={action + ' ' + title} onClick={() => apply(enabled ? 'refresh' : 'toggle')}>
        {enabled && <RefreshCw size={18}/>}
        {busy ? 'Подождите…' : action}
      </Button>}
      {!compact && !enabled && personal && <Button variant="text" disabled={disabled} onClick={()=>apply('prepare')}>
        Подключить без загрузки</Button>}
      {!compact && enabled && <>
        {personal && <Button variant="text" disabled={disabled} onClick={() => apply('access')}>
          {allowReply ? 'Только чтение' : 'Разрешить ответы'}
        </Button>}
        <Button variant="text" onClick={() => apply('toggle')}>Отключить</Button>
      </>}
      {(issue || failed) && <span role="alert">{issue === 'storage' ?
        'Сессия недоступна. Проверьте учебное хранилище. После сброса отключите Telegram и подключите его заново.' :
        'Не удалось получить сообщения. Повторите попытку.'}</span>}
    </div>
  </section>
}

export function ChannelSettings({data}: {data?: CommData}) {
  if (!data || data.generation === undefined) return null
  return <Card className="channel-settings" aria-label="Каналы связи">
    <header><h2>Каналы связи</h2><Chip>Учебный режим</Chip></header>
    <p>Все сообщения вымышлены. Подключение открывает доступ к указанным беседам. Для каждого ответа нужно решение во «Входящих».</p>
    {data.failed ? <Button onClick={data.reload}>Повторить загрузку</Button> :
      <div>{data.accounts.map(account => <ChannelControl key={data.generation + account.connection}
        account={account} generation={data.generation!}/>)}</div>}
    <MessageRules data={data}/>
    <a href="#/inbox/messages">Открыть сообщения</a>
  </Card>
}
