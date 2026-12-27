import { useEffect, useRef, useState } from 'react'
import { Button, Field, Notice, Option, Row, Select } from '@flow/design-system'
import type { EditServerRights, FlowApi, ServerCard, ServerTool, ServerToolAccess, ToolMatrix, ToolPolicy } from '@flow/shared'

// S8-06: the tools of a server with one right each, for the chat and the processes alike.
export const policyNames: Record<ToolPolicy, string> = { allow: 'Разрешить', ask: 'Спросить', deny: 'Запретить' }
const groups: { access: ServerToolAccess; title: string; choices: ToolPolicy[] }[] = [
  { access: 'read', title: 'Только читают', choices: ['allow', 'ask', 'deny'] },
  { access: 'write', title: 'Меняют данные', choices: ['ask', 'deny'] },
  { access: 'unknown', title: 'Не сообщают, что делают', choices: ['allow', 'ask', 'deny'] },
]
type Edit = (change: EditServerRights['change']) => void

/** The right of a tool as the person set it. The roles may differ after an earlier version: then there is no single answer. */
export function rightsOf(matrix: ToolMatrix | undefined, path: string) {
  const rights = new Map<string, ToolPolicy | undefined>()
  for (const row of matrix?.entries ?? []) if (row.path === path && row.role !== 'assistant')
    rights.set(row.tool, rights.has(row.tool) && rights.get(row.tool) !== row.selected ? undefined : row.selected)
  return rights
}

function Right({ label, value, choices, busy, choose }: { label: string; value?: ToolPolicy; choices: ToolPolicy[]; busy: boolean; choose: (policy: ToolPolicy) => void }) {
  return <Select aria-label={label} value={value} disabled={busy} onChange={next => choose(next as ToolPolicy)}>
    {!value && <Option value="" disabled>По-разному</Option>}
    {choices.map(policy => <Option key={policy} value={policy}>{policyNames[policy]}</Option>)}
  </Select>
}

/** Without `matrix` the server is off, and its tools are only listed. */
export function ServerTools({ card, matrix, busy, edit }: { card: ServerCard; matrix?: ToolMatrix; busy: boolean; edit: Edit }) {
  const [filter, search] = useState('')
  const rights = rightsOf(matrix, card.path)
  const limit = matrix?.entries.find(row => row.path === card.path)?.domainPolicy
  const words = filter.trim().toLowerCase()
  const found = card.tools.filter(tool => (tool.title + ' ' + tool.wire + ' ' + tool.description).toLowerCase().includes(words))
  const name = (tool: ServerTool) => tool.title ?? tool.wire
  if (!card.tools.length) return null
  return <section className="server-tools" aria-label="Инструменты">
    {limit && limit !== 'allow' && <Notice kind="warning" action={<Button variant="text" disabled={busy} onClick={() => edit({ kind: 'domain', policy: 'allow' })}>Снять</Button>}>
      {limit === 'deny' ? 'Раньше вы запретили все инструменты этого сервера.' : 'Раньше вы велели спрашивать о каждом инструменте этого сервера.'}</Notice>}
    {card.tools.length > 12 && <Field type="search" aria-label="Найти инструмент" placeholder="Найти инструмент" value={filter} onChange={event => search(event.target.value)} />}
    {groups.map(({ access, title, choices }) => {
      const tools = found.filter(tool => tool.access === access)
      if (!tools.length) return null
      const own = tools.filter(tool => rights.has(tool.name)), values = new Set(own.map(tool => rights.get(tool.name)))
      return <div key={access} className="flow-rows" role="group" aria-label={title}>
        <header><h3>{title}</h3>
          {own.length > 1 && <Right label={title + ': все'} value={values.size === 1 ? [...values][0] : undefined} choices={choices} busy={busy}
            choose={policy => edit({ kind: 'tools', tools: own.map(tool => tool.name), policy })} />}</header>
        {tools.map(tool => <Row key={tool.name} label={name(tool)} hint={tool.description && <span title={tool.description}>{tool.description}</span>}>
          {tool.unusable ? <span>Недоступен агенту</span> : rights.has(tool.name) &&
            <Right label={name(tool)} value={rights.get(tool.name)} choices={choices} busy={busy} choose={policy => edit({ kind: 'tools', tools: [tool.name], policy })} />}
        </Row>)}
      </div>
    })}
    {!found.length && <p className="extension-quiet">Такого инструмента нет.</p>}
  </section>
}

/** The rights of every server that is on. A refused edit shows what holds now. */
export function useServerRights(api: Pick<FlowApi, 'on' | 'mcp'>, generation: number) {
  const [matrix, set] = useState<ToolMatrix>()
  const [failed, fail] = useState<'read' | 'edit'>()
  const [busy, wait] = useState(false)
  const latest = useRef(0)
  const load = useRef(async () => {})
  useEffect(() => {
    load.current = async () => {
      const request = ++latest.current
      try {
        const next = await api.mcp.permissions({ generation })
        if (request === latest.current) { set(next); fail(value => value === 'read' ? undefined : value) }
      } catch { if (request === latest.current) fail('read') }
    }
    const refresh = () => void load.current()
    const stops = [api.on('mcp.changed', refresh), api.on('settings.accessChanged', refresh)]
    refresh()
    return () => { latest.current++; stops.forEach(stop => stop()) }
  }, [api, generation])
  async function edit({ path, revision, digest }: ServerCard, change: EditServerRights['change']) {
    if (busy || !matrix) return
    wait(true)
    fail(undefined)
    try {
      const next = await api.mcp.setPermission({ generation, epoch: matrix.epoch, path, revision, digest, change })
      latest.current++
      set(next)
    } catch {
      await load.current()
      fail('edit')
    } finally { wait(false) }
  }
  return { matrix, failed, busy, edit, retry: () => void load.current() }
}
