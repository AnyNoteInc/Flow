import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { serverImports, type ServerImports } from '@flow/shared'
import { Context7Actions, ImportedServers, observeImports } from './mcp-servers'

const standard = {
  name: 'local', path: 'mcp/local.toml', transport: 'stdio', target: 'example',
  enabled: true, kind: 'standard', secretRequired: false,
} as const
const remote = {
  name: 'tracker', path: 'mcp/tracker.toml', transport: 'https', target: 'https://tracker.invalid',
  enabled: true, kind: 'litellm', secretRequired: true,
} as const
const sample = serverImports.parse({
  items: [standard, remote,
    { ...standard, name: 'desktop', path: 'mcp/desktop.toml', kind: 'desktop' },
    { ...remote, name: 'paused', path: 'mcp/paused.toml', enabled: false }],
  errors: [{ path: 'mcp/broken.toml', line: 3, message: 'Ожидалось <значение>', retained: false }],
})

const oauth = {
  path: 'mcp/context7.toml', oauth: 'context7', revision: 3, digest: 'c'.repeat(64), status: 'unknown',
} as const

it('offers a browser sign-in only on the live Context7 OAuth card and never requests a key', () => {
  const props = { live: true, card: oauth, busy: false, onAction: vi.fn() }
  const html = renderToStaticMarkup(<Context7Actions {...props} />)
  expect(html).toContain('Войти в Context7')
  expect(html).toContain('Выйти из Context7')
  expect(html).toContain('в браузере')
  expect(html).not.toMatch(/<input|<a |<textarea|>Выйти</)
  expect(renderToStaticMarkup(<Context7Actions {...props} live={false} />)).toBe('')
  expect(renderToStaticMarkup(<Context7Actions {...props} card={{ ...oauth, path: 'mcp/other.toml' }} />)).toBe('')
  expect(renderToStaticMarkup(<Context7Actions {...props} card={{ ...oauth, oauth: undefined }} />)).toBe('')
})

it('disables both actions while waiting and shows feedback only for the matching server revision', () => {
  const props = { live: true, card: oauth, busy: true, onAction: vi.fn(), notice: {
    digest: oauth.digest, revision: oauth.revision, message: 'Ждём входа',
  } }
  const html = renderToStaticMarkup(<Context7Actions {...props} />)
  expect(html.match(/<button[^>]*disabled/g)).toHaveLength(2)
  expect(html).toContain('role="status">Ждём входа')
  expect(renderToStaticMarkup(<Context7Actions {...props} card={{ ...oauth, revision: 4 }} />)).not.toContain('Ждём входа')
  expect(renderToStaticMarkup(<Context7Actions {...props} card={{ ...oauth, digest: 'a'.repeat(64) }} />)).not.toContain('Ждём входа')
  const offline = renderToStaticMarkup(<Context7Actions {...props} busy={false} card={{ ...oauth, revision: 4, status: 'offline' }}
    notice={{ error: 'Не удалось войти' }} />)
  expect(offline.match(/<button[^>]*disabled/g)).toHaveLength(2)
  expect(offline).toContain('role="alert">Не удалось войти')
})

it('shows imported settings without offering to connect, start or approve a server', () => {
  const html = renderToStaticMarkup(<ImportedServers {...sample} />)
  expect(html).toContain('Всего 4 · Включено в файлах 3 · Нужен секрет для 1')
  expect(html).toContain('Настройки загружены')
  expect(html).toContain('Только в приложении Codex')
  expect(html).toContain('>Нужен секрет<')
  expect(html).toContain('>Выключен<')
  expect(html).toContain('>example<')
  expect(html).toContain('>https://tracker.invalid<')
  expect(html).toContain('строка 3. Ожидалось &lt;значение&gt;')
  expect(html).not.toMatch(/<button|<a /)
  expect(renderToStaticMarkup(<ImportedServers items={[]} errors={[]} />)).toContain('Нет импортированных серверов')
})

it('replaces an outdated list on read failure and never passes through raw error details', async () => {
  const publish = vi.fn()
  let notify!: () => void
  const imports = vi.fn().mockResolvedValueOnce(sample).mockRejectedValue(new Error('Internal details'))
  const close = observeImports({
    on(_, receive) { notify = receive; return vi.fn() },
    mcp: { imports },
  }, 8, publish)
  await Promise.resolve()
  notify()
  await Promise.resolve()
  close()
  expect(publish.mock.calls).toEqual([[sample], ['error']])
})

it('refreshes for the same owner and ignores responses superseded by edits and account changes', async () => {
  const publish = vi.fn()
  const stop = vi.fn()
  let notify!: () => void
  let resolveInitial!: (result: ServerImports) => void
  const initial = new Promise<ServerImports>(resolve => { resolveInitial = resolve })
  const imports = vi.fn().mockReturnValueOnce(initial).mockResolvedValue(sample)
  const close = observeImports({
    on(event, receive) {
      expect(event).toBe('mcp.changed')
      notify = receive
      return stop
    },
    mcp: { imports },
  }, 8, publish)
  notify()
  await Promise.resolve()
  resolveInitial({ items: [], errors: [] })
  await Promise.resolve()
  notify()
  close()
  await Promise.resolve()
  expect(imports.mock.calls).toEqual([[{ generation: 8 }], [{ generation: 8 }], [{ generation: 8 }]])
  expect(publish).toHaveBeenCalledExactlyOnceWith(sample)
  expect(stop).toHaveBeenCalledOnce()
})
