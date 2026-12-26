import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { ComputerCard } from '@flow/shared'
import { ComputerApproval } from './computer-cards'

const show = (request: ComputerCard['computerRequest']['request']) => {
  const id = '5b7c1c3e-6a47-4c2f-9d53-0a0b3f1f2f10', times = { createdAt: '2026-12-26T10:00:00.000Z', expiresAt: '2026-12-26T10:15:00.000Z' }
  return renderToStaticMarkup(<ComputerApproval generation={1} onResult={() => {}} card={{ id, version: 1, digest: 'a'.repeat(64), status: 'pending',
    createdAt: times.createdAt, computerRequest: { id, version: 1, conversation: id, ...times, request } }} />)
}
it('names the program by its id too, marks the words of the agent and warns about a browser', () => {
  const html = show({ kind: 'app', app: 'com.apple.Safari', name: 'Почта', wants: 'look', risk: 'accounts', purpose: 'Читаю письма' })
  expect(html).toContain('<code>com.apple.Safari</code>')
  expect(html).toContain('Агент пишет: «Читаю письма»')
  expect(html).toContain('действовать от вашего имени')
  expect(html).toContain('Только смотреть')
})
it('has no way to only look when the agent already looks, or on a list', () => {
  expect(show({ kind: 'app', app: 'com.apple.mail', name: 'Почта', wants: 'act' })).not.toContain('Только смотреть')
  const list = show({ kind: 'action', title: 'Удалить 2 письма', items: ['Счёт', 'Отчёт'], app: 'com.apple.mail', name: 'Почта' })
  expect(list).toContain('<li>Счёт</li><li>Отчёт</li>')
  expect(list).not.toContain('Только смотреть')
})
