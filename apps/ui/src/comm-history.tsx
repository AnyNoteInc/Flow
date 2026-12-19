import { useEffect, useState } from 'react'
import { Button } from '@flow/design-system'
import { memoryText, type CommHistory, type CommHistoryEntry, type CommView } from '@flow/shared'
import { ArrowRight, Clock } from './icons'
import { Remember } from './memory-review'
import { watchDate, type WatchData } from './watch-data'
import './comm-history.css'

const names:Record<CommHistoryEntry['kind'],string>={
  draft:'Подготовлен черновик', edit:'Вы сохранили правку', approve:'Вы одобрили отправку',
  sent:'Доставка подтверждена', reject:'Вы отклонили ответ',later:'Вы отложили ответ',resume:'Вы вернули ответ',
}

function NoteFromEdit({item,generation,decision}:{item:CommView;generation:number;decision:string}) {
  const [text,change]=useState('')
  const {id,version,digest}=item
  const value=text.trim()
  return <details className="comm-lesson">
    <summary>Запомнить правило из правки</summary>
    <label>Рабочая заметка для раздела «Люди и каналы»
      <textarea className="flow-field" rows={3} maxLength={1200} value={text} onChange={event=>change(event.target.value)}
        placeholder="Например, в ответе о статусе указывать следующий шаг."/>
    </label>
    <p>Опишите правило своими словами без личных данных. Текст попадёт в память после вашего решения во «Входящих».</p>
    {value && (memoryText.safeParse(value).success ?
      <Remember key={value} origin={{kind:'message',id,version,digest,decision}} text={value} generation={generation}/> :
      <p role="alert">Оставьте одну строку без секретов и разметки.</p>)}
  </details>
}

export function MessageHistory({item,generation,watches}:{item:CommView;generation:number;watches?:WatchData}) {
  const [open,toggle]=useState(false)
  const [history,show]=useState<CommHistory>()
  const [failed,fail]=useState(false)
  const [attempt,retry]=useState(0)
  const {id,version,digest}=item
  useEffect(()=>{
    const api=window.flow
    if (!api || !open) return
    let serial=0
    const refresh=()=>{
      const ticket=++serial
      void api.comms.history({generation,id,version,digest}).then(value=>{
        if (serial===ticket) {show(value);fail(false)}
      },()=>{if (serial===ticket) {show(undefined);fail(true)}})
    }
    const off=api.on('log.append',line=>{
      const fact=line.data?.fact
      if (fact && typeof fact==='object' && 'itemId' in fact && fact.itemId===id) refresh()
    })
    refresh()
    return ()=>{serial++;off()}
  },[id,digest,version,generation,attempt,open])
  const observed=watches?.items.filter(w=>w.target===id && w.source===item.channel && !w.error)??[]
  const edit=history?.entries.find(e=>e.kind==='edit')
  return <details className="comm-history" onToggle={event=>toggle(event.currentTarget.open)}>
    <summary><Clock size={18}/>История решений</summary>
    {failed ? <p role="alert">История недоступна. <Button variant="text" onClick={()=>retry(n=>n+1)}>Повторить</Button></p> :
      history ? <>
        {history.runs.map(run=><nav key={run}>
          <a href={'#/processes?run='+run}>Прогон · {run.slice(0,8)} <ArrowRight size={16}/></a>
          <a href={'#/processes?run='+run+'&tab=log'}>Журнал прогона</a>
        </nav>)}
        {observed.map(w=><nav key={w.id}><a href={'#/watches?id='+w.id}>Наблюдение от {watchDate(w.createdAt)}</a></nav>)}
        {history.entries.length ? <ul>{history.entries.map(e=><li key={e.key}>
          <strong>{names[e.kind]}</strong>
          <span>{watchDate(new Date(e.at).toISOString())} · Версия {e.version}{e.kind==='edit'?' → '+(e.version+1):''}</span>
          {e.log && <a href={'#/logs?session='+e.log.session+'&seq='+e.log.seq}>Событие в журнале</a>}
          <details><summary>Подробности</summary>
            <p>{e.actor==='user'?'Решение пользователя':'Действие системы'} · {new Date(e.at).toLocaleString('ru-RU')}</p>
            {e.decision && <p>Решение · {e.decision}</p>}{e.operation && <p>Операция · {e.operation}</p>}
            <p>Отпечаток версии · {e.digest}</p>
          </details>
        </li>)}</ul>:<p>В этой беседе ещё нет решений.</p>}
        {edit?.decision && !item.service && item.status!=='removed' &&
          <NoteFromEdit decision={edit.decision} item={item} generation={generation}/>}
      </> : <p>Загружаем историю…</p>}
  </details>
}
