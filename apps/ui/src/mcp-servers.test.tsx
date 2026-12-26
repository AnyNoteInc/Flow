import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { serverCard, serverDirectory, serverReason, type FlowApi, type ServerCard, type ServerDirectory } from '@flow/shared'
import { ServerFacts, ServerNotice, observeServers, reasons } from './mcp-servers'

const card = (value: Partial<ServerCard> = {}) => serverCard.parse({
  path: 'mcp/docs.toml', revision: 3, digest: 'c'.repeat(64), name: 'docs', title: 'Документы', origin: { kind: 'user' }, transport: 'stdio',
  target: 'npx -y docs-mcp', folder: '/work', variables: ['DOCS_KEY'], keys: [{ label: 'DOCS_KEY', saved: true }], signedIn: false, status: 'on',
  removed: ['old_search'], roles: ['chat'], projects: [], workflows: [], tools: [
    { name: 'search', wire: 'search', title: 'Поиск', description: 'Поиск по документам', access: 'read' },
    { name: 'add_note', wire: 'addNote', description: '', access: 'write' },
    { name: 'sync', wire: 'sync', description: '', access: 'unknown', unusable: true }], ...value })
const html = (value: Partial<ServerCard>, refusal?: Parameters<typeof ServerNotice>[0]['refusal']) => renderToStaticMarkup(<ServerNotice card={card(value)} refusal={refusal} />)

it('shows the whole command, the names of the variables and what each tool says about itself', () => {
  const facts = renderToStaticMarkup(<ServerFacts card={card()} />)
  for (const text of ['npx -y docs-mcp', '/work', 'DOCS_KEY', 'mcp/docs.toml', '>Поиск<', '>addNote<', 'Только читает', 'Меняет данные', 'Недоступен агенту', 'old_search']) expect(facts).toContain(text)
  expect(renderToStaticMarkup(<ServerFacts card={card({ transport: 'http', target: 'https://docs.example.test/mcp', folder: undefined, variables: [], tools: [], removed: [] })} />))
    .not.toMatch(/Команда|Папка|Переменные|Инструменты|больше не/)
})

it('has words for every reason and says what a changed server waits for', () => {
  for (const reason of serverReason.options) {
    expect(reasons[reason], reason).toMatch(/[.]$/)
    expect(html({ status: 'failed', reason })).toContain(reasons[reason])
  }
  expect(html({})).toBe('')
  expect(html({ status: 'new', keys: [{ label: 'DOCS_KEY', saved: false }] })).toContain(reasons.key)
  expect(html({ status: 'changed' })).toContain('включите сервер снова')
  expect(html({ status: 'key', reason: 'key' })).toContain('role="status"')
  const failed = html({ status: 'failed', reason: 'exited', detail: 'No <config> found' })
  expect(failed).toContain('role="alert"')
  expect(failed).toContain('No &lt;config&gt; found')
  // What the person has just done is said first.
  expect(html({ status: 'failed', reason: 'exited' }, { reason: 'declined' })).toContain(reasons.declined)
})

it('reads the list again on changes, drops late answers and never shows raw errors', async () => {
  const publish = vi.fn(), stop = vi.fn()
  let notify!: () => void, first!: (value: ServerDirectory) => void
  const directory = serverDirectory.parse({ items: [card()], errors: [] })
  const list = vi.fn().mockReturnValueOnce(new Promise<ServerDirectory>(resolve => { first = resolve }))
    .mockResolvedValueOnce(directory).mockRejectedValue(new Error('Internal details'))
  const close = observeServers({ on: ((event: string, receive: () => void) => { expect(event).toBe('mcp.changed'); notify = receive; return stop }) as unknown as FlowApi['on'], mcp: { list } }, 8, publish)
  const settle = async () => { for (let i = 0; i < 4; i++) await Promise.resolve() }
  notify()
  first({ items: [], errors: [] })
  await settle()
  notify()
  await settle()
  expect(publish.mock.calls).toEqual([[directory], ['error']])
  notify()
  close()
  await settle()
  expect(publish).toHaveBeenCalledTimes(2)
  expect(stop).toHaveBeenCalledOnce()
  expect(list.mock.calls.every(([session]) => session.generation === 8)).toBe(true)
})
