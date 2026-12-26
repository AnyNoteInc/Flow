import type { FlowApi, FlowEvents, SettingsValues } from '@flow/shared'
import { expect, it, vi } from 'vitest'
import { observeSettings } from './preferences'

it('preserves live settings when an older IPC read resolves last', async () => {
  let receive!: (message: FlowEvents['settings.changed']) => void
  const publish = vi.fn()
  const stop = vi.fn()
  let resolve!: (value: SettingsValues) => void
  const ready = new Promise<SettingsValues>(done => { resolve = done })
  const api = {
    settings: {
      get: (group: string) => group === 'general' ? ready : Promise.resolve(group === 'data' ? { logLevel: 'info' } :
        group === 'updates' ? { updateChannel: 'pilot' } : group === 'codex' ? { slots: 1 } : { memoryEnabled: false }),
    },
    on: (_event: string, callback: typeof receive) => { receive = callback; return stop },
  } as unknown as FlowApi
  const close = observeSettings(api, publish, vi.fn())
  receive({ group: 'general', patch: { theme: 'dark' } })
  resolve({ theme: 'light', language: 'ru' })
  await vi.waitFor(() => expect(publish).toHaveBeenCalledWith(expect.objectContaining({
    codex: { slots: 1 }, general: { theme: 'dark', language: 'ru' }, data: { logLevel: 'info' }, memory: { memoryEnabled: false }, updates: { updateChannel: 'pilot' },
  })))
  close()
  expect(stop).toHaveBeenCalledOnce()
})

it('matches all groups and finds options across titles, sources and descriptions', async () => {
  const { groupsFor } = await import('./setting-groups')
  expect(groupsFor('')).toHaveLength(11)
  expect(groupsFor('срок')[0]?.id).toBe('data')
  expect(groupsFor('СЕРВЕРЫ mcp').map(group => group.id)).toEqual(['mcp'])
  expect(groupsFor('ГОРЯЧИЕ КЛАВИШИ').map(group => group.id)).toEqual(['general'])
  expect(groupsFor('отзыв доступа').map(group => group.id)).toEqual(['permissions'])
})

it('has no section for connections, repositories, team packages and the deployment mode, and opens none by their old ids', async () => {
  const { groupsFor, sectionId } = await import('./setting-groups')
  for (const words of ['подключения', 'репозитории', 'наборы команды', 'режим развёртывания', 'код приглашения']) expect(groupsFor(words)).toEqual([])
  for (const id of ['connectors', 'repos', 'packages', 'deployment']) expect(sectionId(id)).toBeUndefined()
  expect(sectionId('permissions')).toBe('permissions')
})
