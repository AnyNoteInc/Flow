import {useEffect,useRef,useState} from 'react'
import {Button,Field,Option,Select} from '@flow/design-system'
import {messageWatch,sameRevision,type CommRow,type WatchAction,type WatchInput,type WatchView} from '@flow/shared'
import {Eye,Science,X} from './icons'
import {actionLabels,watchCreators,watchDate,watchSources,type WatchData} from './watch-data'
import {useWatchLimits} from './observation-rule'
import './comm-watch.css'

export function FollowMessage({row,data,compact=false,sample=false,disabled=false}:{
  row:CommRow;data?:WatchData;compact?:boolean;sample?:boolean;disabled?:boolean
}) {
  const [form,edit]=useState<{row:CommRow;watch?:WatchView;generation:number}>()
  const [busy,wait]=useState(false)
  const [failed,fail]=useState(false)
  const generation=data?.generation
  if (!data || generation===undefined || row.status==='removed' || row.service) return null
  const watch=data.items.find(w=>w.target===row.id && w.source===row.channel && w.status==='waiting')
  async function act(cancel:boolean) {
    if (busy || generation===undefined) return
    fail(false);wait(true)
    try {
      if (cancel && watch) await window.flow!.watches.cancel({generation,id:watch.id,revision:watch.revision})
      else await window.flow!.comms.sampleReply({generation,id:row.id,digest:row.digest,version:row.version})
    } catch { fail(true) } finally { wait(false) }
  }
  return <div className="comm-watch" data-compact={compact} aria-label="Ожидание ответа">
    {watch ? <>
      <a className="run-link" href={'#/watches?id='+watch.id}><Eye size={18}/>Следим до {watchDate(watch.expiresAt)}</a>
      {!compact && <>
        <small>Автор · {watchCreators[watch.creator]}{watch.error?' · Проверьте подключение':''}</small>
        {watch.creator!=='process' && <Button disabled={busy || disabled} variant="text" onClick={()=>edit({row,watch,generation})}>Изменить наблюдение</Button>}
        <Button disabled={busy} variant="text" onClick={()=>act(true)}>{watch.creator==='process'?'Снять и остановить прогон':'Снять'}</Button>
      </>}
    </> : <Button variant="tonal" disabled={disabled || busy || data.loading || data.failed} onClick={()=>edit({row,watch,generation})}><Eye size={18}/>Следить</Button>}
    {sample && watch && !watch.error && <Button variant="text" disabled={busy || disabled} onClick={()=>act(false)}>
      <Science size={17}/>Получить учебный ответ</Button>}
    {failed && <span role="alert">Проверьте доступ к беседе и версию наблюдения.</span>}
    {form?.generation===generation && form.row.id===row.id && <MessageWatchForm item={form.watch} message={form.row}
      generation={form.generation} finish={()=>edit(undefined)}/>}
  </div>
}

type Destination = Extract<WatchAction, { kind: 'run' }>
const localTime = (date: Date) => new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
/** The wait for a reply in a conversation. */
export function MessageWatchForm({ item, message, generation, finish }: {
  item?: WatchView; message: CommRow; generation: number; finish: (saved?: WatchView) => void
}) {
  const form = useRef<HTMLDialogElement>(null)
  const limits = useWatchLimits()
  const [expires, until] = useState(item ? localTime(new Date(item.expiresAt)) : '')
  const [repeat, recurring] = useState(item?.repeat ?? false)
  const [meaning, semantic] = useState(!!item?.condition.meaning)
  const [contains, match] = useState(item?.condition.contains ?? '')
  const [kind, setKind] = useState<WatchAction['kind']>(item?.action.kind ?? 'notify')
  const [expiry, onExpiry] = useState<WatchInput['onExpiry']>(item?.onExpiry ?? 'notify')
  const [targets, setTargets] = useState<Destination[]>([])
  const [workflow, change] = useState(item?.action.kind === 'run' ? item.action.id : '')
  const [failed, fail] = useState(false)
  const [saving, save] = useState(false)
  const [mention, onlyMention] = useState(item?.condition.event === 'mattermost.mention')
  const question = item?.condition.meaning ?? 'Указан срок или время'
  useEffect(() => {
    const dialog = form.current!
    dialog.showModal()
    let active = true
    const api = window.flow!
    void api.workflows.list().then(async rows => {
      const result = await Promise.all(rows.filter(row => row.state === 'active' && row.id !== 'sentry-fix').map(async row => {
        const { published } = await api.workflows.get(row.id)
        if (!published || published.graph.trigger.kind === 'message') return
        const { revision, digest } = published
        return { kind: 'run' as const, id: row.id, version: { revision, digest } }
      }))
      if (active) setTargets(result.filter((value): value is Destination => !!value))
    }).catch(() => { if (active) fail(true) })
    return () => { active = false; dialog.close() }
  }, [])
  const destination = targets.find(row => row.id === workflow)
  async function submit() {
    if (saving || !window.flow) return
    save(true)
    fail(false)
    try {
      const { condition: base, source, project, target } = messageWatch(message.channel, message.id)
      const condition = { ...(mention ? { event: 'mattermost.mention' as const } : base), ...(contains.trim() && { contains: contains.trim() }), ...(meaning && { meaning: question }) }
      const action = kind === 'run' ? destination : { kind }
      if (!action) throw new Error('Missing target')
      const input = { condition, repeat, action, onExpiry: expiry, ...(expires && { expiresAt: new Date(expires).toISOString() }) }
      finish(item ? await window.flow.watches.update({ generation, id: item.id, patch: { revision: item.revision, ...input } }) :
        await window.flow.watches.create({ generation, message: { id: message.id, version: message.version, digest: message.digest }, runId: message.runId, input: { source, project, target, ...input } }))
    } catch { fail(true); save(false) }
  }
  return <dialog ref={form} className="watch-dialog" aria-labelledby="watch-title"
    onCancel={event => { event.preventDefault(); if (!saving) finish() }}>
    <form onSubmit={event => { event.preventDefault(); void submit() }}>
      <header><h2 id="watch-title">{item ? 'Изменить наблюдение' : 'Новое наблюдение'}</h2>
        <Button variant="icon" type="button" disabled={saving} aria-label="Закрыть" onClick={() => finish()}><X size={21} /></Button>
      </header>
      <strong>{watchSources[message.channel]} · {message.subject}</strong>
      <p>Новый ответ от {message.author} в этой беседе. Старые сообщения и правки пропускаются.</p>
      {message.channel === 'mattermost' && <label className="watch-toggle">Только упоминания
        <input type="checkbox" className="flow-switch" role="switch" checked={mention} onChange={event => onlyMention(event.target.checked)} /></label>}
      <label>Текст содержит<Field value={contains} maxLength={100} placeholder="Любой ответ" onChange={event => match(event.target.value)} /></label>
      <label className="watch-toggle">Проверка Codex · {question}
        <input className="flow-switch" type="checkbox" role="switch" disabled={!limits.semantic && !meaning} checked={meaning} onChange={event => semantic(event.target.checked)} /></label>
      <small>{limits.semantic ? 'Только после точного совпадения. В тестовом режиме используется запись без памяти.' : 'Проверка смысла выключена в настройках.'}</small>
      <label>Действие при совпадении<Select className="flow-field" value={kind} onChange={next => setKind(next as WatchAction['kind'])}>
        {Object.entries(actionLabels).filter(([key]) => key !== 'escalate').map(([key, text]) => <Option key={key} value={key}>{text}</Option>)}
      </Select></label>
      {kind === 'run' && <>
        <label>Согласованная версия
          <Select className="flow-field" value={workflow} onChange={change} required>
            <Option value="">{targets.length ? 'Выберите процесс' : 'Нет доступных процессов'}</Option>
            {targets.map(row => <Option key={row.id} value={row.id}>{row.id} · версия {row.version.revision}</Option>)}
          </Select>
        </label>
        {item?.action.kind === 'run' && item.action.id === workflow && destination && !sameRevision(item.action.version, destination.version) &&
          <small>После сохранения будет выбрана новая версия процесса.</small>}
        <small>Для каждого запуска потребуется подтверждение во «Входящих».</small>
      </>}
      <div className="watch-pair">
        <label>Срок наблюдения<Field type="datetime-local" value={expires} required={!!item} min={localTime(new Date())} onChange={event => until(event.target.value)} /></label>
        <label>Если срок истёк<Select className="flow-field" value={expiry} onChange={next => onExpiry(next as WatchInput['onExpiry'])}>
          <Option value="notify">Уведомить</Option><Option value="draft">Создать черновик</Option><Option value="escalate">Эскалация во «Входящих»</Option>
        </Select></label>
      </div>
      {!expires && <small>По умолчанию — {limits.days} дн.</small>}
      <label className="watch-toggle">Продолжить после срабатывания
        <input type="checkbox" className="flow-switch" role="switch" checked={repeat} onChange={event => recurring(event.target.checked)} /></label>
      {failed && <p role="alert">Не удалось сохранить. Проверьте срок, права, лимит и текущую версию.</p>}
      <footer><Button type="button" variant="text" disabled={saving} onClick={() => finish()}>Отмена</Button>
        <Button type="submit" variant="primary" disabled={saving || (kind === 'run' && !destination)}>{item ? 'Сохранить изменения' : 'Начать наблюдение'}</Button></footer>
    </form>
  </dialog>
}
