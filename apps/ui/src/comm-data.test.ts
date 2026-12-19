import { it, expect } from 'vitest'
import { commStatus, type CommRow } from '@flow/shared'
import { commHref, conversationCards } from './comm-data'

it('counts only conversations that require an action and links history to the same IDs', () => {
  const rows = commStatus.options.map(status => ({ id: status, status, at: 1 } as CommRow))
  const cards = conversationCards(rows)
  expect(cards.filter(c => c.status === 'pending').map(c => c.id)).toEqual(['draft','manual','review','unknown','failed'])
  expect(cards.filter(c => c.status === 'closed').map(c => c.id)).toEqual(['sent','rejected'])
  expect(commHref('message')).toEqual('#/inbox/messages?item=message')
})
