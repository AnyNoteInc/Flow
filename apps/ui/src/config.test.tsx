import type { ConfigReport } from '@flow/shared'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { ConfigPanel, observeConfig, Report } from './config'

const sample: ConfigReport = {
  loaded: ['AGENTS.md'],
  pending: ['mcp/git.toml'],
  errors: [{ path: 'mcp/invalid.toml', line: 4, message: 'Ожидалось <значение>' }],
}

it('says nothing beside the Inbox without a desktop bridge and explains itself on its own page', () => {
  vi.stubGlobal('window', {})
  try {
    expect(renderToStaticMarkup(<ConfigPanel summary />)).toBe('')
    const html = renderToStaticMarkup(<ConfigPanel />)
    expect(html).toContain('настольном приложении')
    expect(html).not.toContain('Открыть папку')
  } finally {
    vi.unstubAllGlobals()
  }
})

it('shows file details and escapes parser errors outside the summary', () => {
  const html = renderToStaticMarkup(<Report report={sample} summary={false} />)
  expect(html).toContain('AGENTS.md')
  expect(html).toContain('mcp/git.toml')
  expect(html).toContain('mcp/invalid.toml')
  expect(html).toContain('строка 4')
  expect(html).toContain('Ожидалось &lt;значение&gt;')
  expect(renderToStaticMarkup(<Report report={sample} summary />)).not.toContain('mcp/')
})

it('prefers live updates over an out-of-date initial response', async () => {
  const publish = vi.fn()
  const stop = vi.fn()
  let notify!: (report: ConfigReport) => void
  const close = observeConfig({
    on(event, receive) {
      expect(event).toBe('config.changed')
      notify = receive
      return stop
    },
    config: { report: async () => ({ loaded: [], pending: [], errors: [] }) },
  }, publish)
  notify(sample)
  await Promise.resolve()
  expect(publish).toHaveBeenCalledExactlyOnceWith(sample)
  close()
  expect(stop).toHaveBeenCalledOnce()
})

it('discards requests in flight after leaving the screen', async () => {
  const publish = vi.fn()
  const close = observeConfig({ on: () => vi.fn(), config: { report: async () => sample } }, publish)
  close()
  await Promise.resolve()
  expect(publish).not.toHaveBeenCalled()
})
