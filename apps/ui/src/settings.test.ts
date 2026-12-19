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
  expect(groupsFor('')).toHaveLength(15)
  expect(groupsFor('код приглашения').map(group => group.id)).toEqual(['deployment'])
  expect(groupsFor('срок')[0]?.id).toBe('data')
  expect(groupsFor('СЕРВЕРЫ mcp').map(group => group.id)).toEqual(['mcp'])
  expect(groupsFor('ГОРЯЧИЕ КЛАВИШИ').map(group => group.id)).toEqual(['general'])
  expect(groupsFor('отзыв доступа').map(group => group.id)).toEqual(['permissions'])
})

it('normalizes the team server address to an origin with a trailing slash', async () => {
  const { normalizeServer } = await import('./deployment-settings')
  expect(normalizeServer(' https://127.0.0.1:8443 ')).toBe('https://127.0.0.1:8443/')
  expect(normalizeServer('https://team.example/')).toBe('https://team.example/')
  expect(normalizeServer('https://team.example/path')).toBe('https://team.example/path')
  expect(normalizeServer('не адрес')).toBe('не адрес')
})
