import { useEffect, useRef, useState } from 'react'
import { Button } from '@flow/design-system'
import { sampleQuestion, type CommCode, type CommStyle, type CommView } from '@flow/shared'

const labels = { short: 'Коротко', detailed:'Подробно', formal:'Формально' } as const
type Props = { live?: boolean; item: CommView; generation: number; text: string; change: (text: string) => void; busy: boolean }
export function Suggestions({ live = false,item,generation,text,change,busy }: Props) {
  const [style,choose] = useState<CommStyle>('short')
  const [proposal,show] = useState<{ before:string; after:string }>()
  const [proof,code] = useState<CommCode>()
  const [working,wait] = useState(false)
  const [error,fail] = useState(false)
  const seq = useRef(0)
  const query = { generation,id:item.id,version:item.version,digest:item.digest }
  const { analysis, links } = item
  useEffect(() => {
    const revoke = () => { seq.current++; show(undefined); code(undefined); wait(false) }
    const off = window.flow?.on('settings.accessChanged',revoke)
    return () => { seq.current++; off?.() }
  }, [])
  useEffect(() => { if (proposal && proposal.before !== text) show(undefined) }, [proposal,text])
  async function request(mode: 'rewrite' | 'code') {
    if (busy || working) return
    const ticket = ++seq.current
    wait(true); fail(false); show(undefined)
    try {
      if (mode === 'rewrite') {
        const result = await window.flow!.comms.rewrite({ ...query,style })
        if (ticket === seq.current) show({ before:text,after:result.text })
      } else {
        const result = await window.flow!.comms.verifyCode(query)
        if (ticket === seq.current) code(result)
      }
    } catch { if (ticket === seq.current) fail(true) }
    finally { if (ticket === seq.current) wait(false) }
  }
  if (!analysis) return null
  return <>
    {analysis.group === 'draft' && !item.runId && (live || !!links?.length) && <div className="comm-styles">
      <div role="group" aria-label="Стиль ответа">{(Object.keys(labels) as CommStyle[]).map(key =>
        <Button key={key} disabled={working || busy} variant={style === key ? 'tonal' : 'text'}
          aria-pressed={style === key} onClick={() => { choose(key); show(undefined) }}>{labels[key]}</Button>)}</div>
      <Button variant="text" disabled={working || busy} onClick={() => request('rewrite')}>Переписать</Button>
    </div>}
    {proposal && proposal.before === text && <section aria-label="Сравнение вариантов" className="comm-compare">
      <h3>Текущий текст</h3><p>{proposal.before}</p>
      <h3>Новый вариант</h3><p>{proposal.after}</p>
      <footer>
        <Button variant="tonal" disabled={busy} onClick={() => { change(proposal.after); show(undefined) }}>Использовать вариант</Button>
        <Button variant="text" onClick={() => show(undefined)}>Оставить мой текст</Button>
      </footer>
    </section>}
    <details className="comm-why">
      <summary>Почему так</summary>
      <p>{analysis.reason}</p>
      {analysis.workflow === 'sentry-fix' && <p>Связанный процесс · Исправление ошибки Sentry</p>}
      {!!links?.length && <p>Пояснения видны только вам. Получатель увидит текст из поля ответа.</p>}
      {links?.map(link => <section key={link.id}>
        <strong>{link.title}</strong><small>{link.id} · версия {link.version}</small>
        <p>{link.summary}</p><code>{link.url}</code>
        {text.split(/\s+/).includes(link.url) ? <small>Ссылка уже в ответе</small> :
          <Button variant="text" disabled={busy || working || text.length + link.url.length + 2 > 4000}
            onClick={() => change([text.trim(),link.url].filter(Boolean).join('\n\n'))}>Вставить ссылку · {link.id}</Button>}
      </section>)}
      {item.codeAvailable && <section>
        <strong>Связанный вопрос по коду</strong>
        <p>{sampleQuestion}</p>
        <Button variant="tonal" disabled={busy || working} onClick={() => request('code')}>Проверить по коду</Button>
        {proof && <div className="comm-proof"><p>{proof.explanation}</p>
          <code>{proof.project} · версия {proof.revision} · {proof.commit}</code>
          <p>{proof.citation.file} · строка {proof.citation.line}</p></div>}
      </section>}
    </details>
    {working && <p role="status">{live ? 'Codex готовит вариант…' : 'Проверяем учебные данные…'}</p>}
    {error && <p role="alert">{live ? 'Codex не подготовил вариант. Попробуйте ещё раз.' : 'Не удалось проверить источник. Попробуйте снова после завершения разбора.'}</p>}
  </>
}
