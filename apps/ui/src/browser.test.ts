import { describe, expect, it } from 'vitest'
import type { BrowserTab } from '@flow/shared'
import { noticeText, tabLabel } from './browser'

const tab = (patch: Partial<BrowserTab>): BrowserTab => ({
  id: '00000000-0000-4000-8000-000000000001', url: 'https://example.com/a', title: '', loading: false, back: false, forward: false, ...patch,
})

describe('browser panel', () => {
  it('names a tab by its title, then its host', () => {
    expect(tabLabel(tab({ title: '  Кабинет ' }))).toBe('Кабинет')
    expect(tabLabel(tab({}))).toBe('example.com')
    expect(tabLabel(tab({ url: 'http://127.0.0.1:5173/x' }))).toBe('127.0.0.1:5173')
    expect(tabLabel(tab({ url: 'about:blank' }))).toBe('Новая вкладка')
    expect(tabLabel(tab({ url: '' }))).toBe('Новая вкладка')
  })
  it('explains why a page did not open', () => {
    expect(noticeText(tab({}))).toBe('')
    expect(noticeText(tab({ notice: 'failed', detail: 'ERR_CONNECTION_REFUSED' }))).toBe('Страница не открылась: ERR_CONNECTION_REFUSED.')
    expect(noticeText(tab({ notice: 'failed' }))).toBe('Страница не открылась.')
    expect(noticeText(tab({ notice: 'external' }))).toMatch(/другую программу/)
    expect(noticeText(tab({ notice: 'download' }))).toMatch(/Загрузки .* выключены/)
  })
})
