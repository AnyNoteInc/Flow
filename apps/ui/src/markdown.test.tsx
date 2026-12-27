import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { diagramName, picture } from './diagram'
import { Markdown, maxMarkdown, misleading, webAddress } from './markdown'
import { OpenAddress } from './open-address'

const html = (text: string) => renderToStaticMarkup(<Markdown text={text} />)
const linked = (text: string) => renderToStaticMarkup(<OpenAddress value={() => {}}><Markdown text={text} /></OpenAddress>)

it('renders headings below those of the page, lists, tasks and tables', () => {
  const result = html('# Итог\n\n- один\n- [x] готово\n\n| Дело | Срок |\n| --- | --- |\n| Договор | пятница<br>утро |')
  expect(result).toContain('<h3 data-level="1">Итог</h3>')
  expect(result).toContain('type="checkbox"')
  expect(result).toContain('<th>Дело</th>')
  expect(result).toMatch(/пятница<br\/>\s*утро/)
  expect(result).not.toContain('<h1>')
})

it('keeps HTML of a text as text and loads no pictures', () => {
  const result = linked('<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n![план](https://tracker.example.org/pixel.png?q=secret)')
  expect(result).not.toMatch(/<script|<img|onerror=[^&]*alert\(1\)>/)
  expect(result).toContain('&lt;script&gt;')
  expect(result).toContain('Изображение: план')
})

it('leaves HTML out where the text is a file of a repository', () => {
  const text = '<p align="center"><img src="logo.png"></p>\n\n# Поток\n\nНажмите <kbd>K</kbd>.<br>'
  const page = renderToStaticMarkup(<Markdown text={text} html={false} />)
  expect(page).toContain('Поток</h3>')
  expect(page).toContain('Нажмите K.')
  expect(page).not.toMatch(/img|kbd|align/)
})

it('opens only web addresses, and shows where a misleading link leads', () => {
  for (const address of ['javascript:alert(1)', 'file:///etc/passwd', 'flow://ui/index.html', '#/settings', 'src/index.ts', 'https://user:pass@example.org/'])
    expect(linked('[текст](' + address + ')')).not.toContain('<a ')
  expect(linked('[отчёт](https://example.org/a)')).toContain('<a href="https://example.org/a"')
  expect(html('[отчёт](https://example.org/a)')).not.toContain('<a ')
  expect(linked('[https://bank.example.com](https://evil.example.org/x)')).toContain('(evil.example.org)')
  expect(misleading('github.com/org/repo', webAddress('https://github.com/org/repo')!)).toBe(false)
  expect(misleading('открыть отчёт', webAddress('https://example.org/')!)).toBe(false)
  expect(misleading('банк.рф', webAddress('https://example.org/')!)).toBe(true)
  expect(misleading('банк.рф', webAddress('https://банк.рф/вход')!)).toBe(false)
})

it('shows code with its language, and a diagram instead of its source', () => {
  expect(html('```ts\nconst a = 1 < 2\n```')).toMatch(/<span>ts<\/span>[\s\S]*const a = 1 &lt; 2/)
  const drawing = html('```mermaid\nflowchart LR\n A-->B\n```')
  expect(drawing).toContain('Блок-схема')
  expect(drawing).toContain('Рисуем схему')
  expect(diagramName('%% заметка\nsequenceDiagram\n A->>B: x')).toBe('Диаграмма последовательности')
  expect(diagramName('')).toBe('Схема')
  expect(picture('<svg onload="x"/>')).toBe('data:image/svg+xml;charset=utf-8,%3Csvg%20onload%3D%22x%22%2F%3E')
})

it('shows a text as it is when it is too long or nested too deep', () => {
  expect(html('**a** '.repeat(maxMarkdown))).toMatch(/^<div class="markdown"><p class="markdown-plain">\*\*a\*\*/)
  const start = performance.now()
  expect(html('>'.repeat(maxMarkdown - 1))).toContain('markdown-plain')
  expect(html('- '.repeat(100) + 'a')).toContain('markdown-plain')
  expect(performance.now() - start).toBeLessThan(1000)
  expect(html('> цитата\n> > ответ')).toContain('<blockquote>')
})
