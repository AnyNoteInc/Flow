import type { FlowApi, FlowEvents, SettingsValues } from '@flow/shared'
import { expect, it, vi } from 'vitest'
import { observeSettings } from './settings'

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
  await vi.waitFor(() => expect(publish).toHaveBeenCalledWith({
    codex: { slots: 1 }, general: { theme: 'dark', language: 'ru' }, data: { logLevel: 'info' }, memory: { memoryEnabled: false }, updates: { updateChannel: 'pilot' },
  }))
  close()
  expect(stop).toHaveBeenCalledOnce()
})
