import { it, expect } from 'vitest'
import { commStatus, type CommRow } from '@flow/shared'
import { commHref, conversationCards, readConversations } from './comm-data'

it('counts only conversations that require an action and links history to the same IDs', () => {
  const rows = commStatus.options.map(status => ({ id: status, status, at: 1 } as CommRow))
  const cards = conversationCards(rows)
  expect(cards.filter(c => c.status === 'pending').map(c => c.id)).toEqual(['draft','manual','review','unknown','failed'])
  expect(cards.filter(c => c.status === 'closed').map(c => c.id)).toEqual(['sent','rejected'])
  expect(commHref('message')).toEqual('#/inbox/messages?item=message')
})

it('reads beyond the first page for counts and prevents duplicate or stale cursors', async () => {
  const rows = Array.from({ length: 58 }, (_,i) => ({ id: String(i), at:i, status:'manual' } as CommRow))
  const counts = { telegram: 58, mail:0, mattermost:0 }
  const list = async ({before,limit=50}: {before?:string;limit?:number}) => {
    const i = before ? Number(before)+1 : 0
    const page = rows.slice(i,i+limit)
    return { rows:page, next:i+limit<rows.length ? page.at(-1)!.id : null,counts,pending:58 }
  }
  const all = await readConversations(1,list,() => true)
  expect(all.rows).toEqual(rows)
  expect(conversationCards(all.rows)).toHaveLength(58)
  await expect(readConversations(1,()=>list({}),()=>true)).rejects.toThrow('Changed listing')
  expect((await readConversations(1,list,()=>false)).rows).toHaveLength(6)
})
