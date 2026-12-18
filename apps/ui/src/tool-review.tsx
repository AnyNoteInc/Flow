import { useEffect, useState } from 'react'
import type { ToolCard } from '@flow/shared'
import { Button, Chip } from '@flow/design-system'
import { serverRoles } from './setting-groups'

export function useToolCards(generation?: number) {
  const [data, set] = useState<{ generation: number; items: ToolCard[] }>()
  useEffect(() => {
    const api = window.flow
    if (!api || generation === undefined) return
    let serial = 0
    const refresh = () => {
      const ticket = ++serial
      void api.inbox.tools({ generation }).then(items => {
        if (ticket === serial) set({ generation, items })
      }, () => { if (ticket === serial) set(undefined) })
    }
    const events = [api.on('tools.changed', refresh), api.on('mcp.changed', refresh), api.on('settings.accessChanged', refresh)]
    refresh()
    return () => { serial++; events.forEach(stop => stop()) }
  }, [generation])
  return data && data.generation === generation ? data.items : []
}

export function ToolApproval({ card, generation, onResult }: {
  card: ToolCard; generation: number; onResult: (result: string) => void
}) {
  const [busy, wait] = useState(false)
  const { id, digest, version, toolRequest: review } = card
  const { target, input } = review
  async function decide(decision: 'approve' | 'reject') {
    if (!window.flow || busy) return
    wait(true)
    try {
      await window.flow.inbox.decideTool({ generation, id, digest, version, decision })
      onResult(decision === 'approve' ? 'Разрешён один вызов. Результат появится в исходном треде.' : 'Вызов отклонён.')
    } catch { onResult('Запрос устарел или права изменились. Вызов не подтверждён.') }
    finally { wait(false) }
  }
  return <article className="decision-card" aria-label="Разрешение инструмента">
    <header className="decision-source"><Chip>Учебный MCP</Chip><span>{serverRoles[target.role]}</span>
      {review.runId && <a href={'#/processes?run=' + review.runId}>Открыть прогон</a>}</header>
    <h2>{target.tool === 'add_comment' ? 'Добавить комментарий к ' + input.target + '?' : 'Разрешить поиск?'}</h2>
    <p><code>{target.name}</code> · {target.path} · Версия {target.revision}</p>
    <p>Получатель · <code>{[review.endpoint, ...review.args].join(' ')}</code></p>
    {review.project && <p>Проект · {review.project} · {review.workflow}</p>}
    <div className="decision-draft">{Object.entries(input).map(([key, value]) =>
      <p key={key}><strong>{key === 'query' ? 'Запрос' : key === 'target' ? 'Обращение' : 'Комментарий'}</strong> · {value}</p>)}</div>
    <p>Только на этом устройстве. Решение действует до {new Date(review.expiresAt).toLocaleTimeString('ru-RU')}.</p>
    <footer>
      <Button variant="primary" disabled={busy} onClick={() => void decide('approve')}>Разрешить один раз</Button>
      <Button variant="text" disabled={busy} onClick={() => void decide('reject')}>Отклонить</Button>
    </footer>
  </article>
}
