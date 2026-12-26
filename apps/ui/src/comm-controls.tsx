import { useRef, useState } from 'react'
import { Button } from '@flow/design-system'
import type { ChannelFailure, CommAccount } from '@flow/shared'
import { RefreshCw } from './icons'
import { channelNames } from './comm-data'
import './comm-controls.css'

const reasons: Record<ChannelFailure, string> = {
  address: 'По адресу подключения отвечает не эта система.', certificate: 'macOS не доверяет сертификату сервера.',
  credentials: 'Сервер не принял имя или пароль. Проверьте подключение.', permissions: 'Недостаточно прав на почтовый ящик.',
  unreachable: 'Сервер недоступен. «Поток» повторит попытку сам.', incompatible: 'Сервер ответил в неизвестном формате.',
  signin: 'Telegram просит войти заново.', account: 'В Telegram вошли под другой учётной записью. Подключите канал заново.',
  keychain: 'Хранилище ключей macOS недоступно.',
}
const messenger: Partial<Record<ChannelFailure, string>> = {
  credentials: 'Telegram не принял api_id и api_hash.', unreachable: 'Telegram недоступен. «Поток» повторит попытку сам.',
  incompatible: 'Telegram сейчас недоступен в этой сборке или ответил в неизвестном формате.',
}
export function ChannelControl({ account, generation, live = false }: { account: CommAccount; generation: number; live?: boolean }) {
  const request = useRef(0)
  const [busy,wait] = useState(false)
  const [failed,fail] = useState(false)
  const { channel, connection, enabled, revision, allowReply, state, issue, reason, lastSync } = account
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
  return <section className="comm-control" aria-label={name}>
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
      {!live && !enabled && personal && <Button variant="text" disabled={disabled} onClick={()=>apply('prepare')}>
        Подключить без загрузки</Button>}
      {enabled && <>
        {personal && <Button variant="text" disabled={disabled} onClick={() => apply('access')}>
          {allowReply ? 'Только чтение' : 'Разрешить ответы'}
        </Button>}
        <Button variant="text" onClick={() => apply('toggle')}>Отключить</Button>
      </>}
      {(issue || failed) && <span role="alert">{reason ? channel === 'telegram' && messenger[reason] || reasons[reason] : issue === 'storage' ?
        'Сессия недоступна. Проверьте учебное хранилище. После сброса отключите Telegram и подключите его заново.' :
        'Не удалось получить сообщения. Повторите попытку.'}</span>}
    </div>
  </section>
}
