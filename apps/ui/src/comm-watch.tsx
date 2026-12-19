import {useState} from 'react'
import {Button} from '@flow/design-system'
import type {CommRow,WatchView} from '@flow/shared'
import {Eye,Science} from './icons'
import {WatchForm} from './watch-form'
import {watchCreators,watchDate,type WatchData} from './watch-data'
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
    {form?.generation===generation && form.row.id===row.id && <WatchForm item={form.watch} message={form.row}
      generation={form.generation} finish={()=>edit(undefined)}/>}
  </div>
}
