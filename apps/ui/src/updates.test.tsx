import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { releaseName, type FlowApi, type UpdatesStatus } from '@flow/shared'
import { UpdateSettings, updateSummary } from './updates'

const status = (over: Partial<UpdatesStatus>): UpdatesStatus => ({ version: '0.1.0', build: 3, channel: 'pilot', configured: true, state: 'idle', ...over })
const latest = { version: '0.1.0', build: 4, published: '2026-12-26T09:00:00Z', notes: '', size: 566_282_511 }

it('says what is known about new versions in words', () => {
  expect(releaseName({ version: '0.1.0', build: 4 })).toBe('0.1.0 · сборка 4')
  expect(releaseName({ version: '0.2.0', build: null })).toBe('0.2.0')
  expect(updateSummary(status({ configured: false }))).toContain('в установленном приложении')
  expect(updateSummary(status({}))).toContain('ещё не выполнялась')
  expect(updateSummary(status({ checkedAt: '2026-12-26T09:00:00Z' }))).toContain('последняя версия')
  expect(updateSummary(status({ latest }))).toContain('566')
  expect(updateSummary(status({ latest, state: 'downloading', progress: 0.429 }))).toContain('42')
  expect(updateSummary(status({ latest: { ...latest, size: undefined } }))).toContain('странице версии')
  expect(updateSummary(status({ failure: 'access' }))).toContain('закрыт')
})

it('shows the three switches with their saved state', () => {
  const html = renderToStaticMarkup(<UpdateSettings api={{ updates: {} } as FlowApi} values={{ updateCheck: true, updateDownload: false, updateChannel: 'stable' }} busy={false} save={() => {}} />)
  expect(html.match(/role="switch"[^>]*checked=""|checked=""[^>]*role="switch"/g)).toHaveLength(1)
  expect(html).toContain('aria-label="Проверять автоматически"')
})
