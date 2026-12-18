import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { Button, Field, NavigationLink } from './index.js'

it('preserves accessible names and avoids implicit form submission', () => {
  const html = renderToStaticMarkup(
    <form>
      <Field aria-label="Имя" />
      <Button disabled>Отмена</Button>
      <Button type="submit" variant="primary">Сохранить</Button>
    </form>,
  )
  expect(html).toContain('aria-label="Имя"')
  expect(html).toContain('type="button" disabled=""')
  expect(html).toContain('type="submit"')
})

it('only announces the active page and a nonempty badge', () => {
  const item = { href: '#/inbox', label: 'Входящие', icon: null }
  const active = renderToStaticMarkup(<NavigationLink {...item} active badge={4} />)
  expect(active).toContain('aria-current="page"')
  expect(active).toContain('class="flow-badge">4<')
  const inactive = renderToStaticMarkup(<NavigationLink {...item} active={false} badge={0} />)
  expect(inactive).not.toContain('aria-current')
  expect(inactive).not.toContain('flow-badge')
})
