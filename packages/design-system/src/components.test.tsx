import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { Button, Field, NavigationLink, Option, OptionGroup, SearchSelect, Select } from './index.js'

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

it('shows the text of the chosen option, also from a group or without a value of its own', () => {
  const render = (value: string | number) => renderToStaticMarkup(
    <Select aria-label="Маршрут" value={value} onChange={() => {}}>
      <Option value="">Любой</Option>
      {[7, 8].map(day => <Option key={day}>{day}</Option>)}
      {false}
      <OptionGroup label="Процессы"><Option value="night">Сводка · версия {2}</Option></OptionGroup>
    </Select>,
  )
  expect(render('')).toContain('>Любой</span>')
  expect(render(8)).toContain('>8</span>')
  expect(render('night')).toContain('>Сводка · версия 2</span>')
  expect(render('night')).toMatch(/<button[^>]*role="combobox"[^>]*aria-label="Маршрут"|<button[^>]*aria-label="Маршрут"[^>]*role="combobox"/)
  expect(render('gone')).toContain('<span class="flow-select-value"></span>')
})

it('refuses children it cannot list', () => {
  expect(() => renderToStaticMarkup(<Select value="" onChange={() => {}}><option value="">Нет</option></Select>)).toThrow()
})

it('shows the chosen branch of a long list and names the trigger', () => {
  const options = Array.from({ length: 300 }, (_, index) => ({ value: 'b' + index, label: 'feature/' + index }))
  const html = renderToStaticMarkup(<SearchSelect aria-label="Основа" value="b42" options={options} onChange={() => {}} />)
  expect(html).toContain('>feature/42</span>')
  expect(html).toContain('aria-label="Основа"')
  expect(renderToStaticMarkup(<SearchSelect aria-label="Основа" value="gone" options={options} onChange={() => {}} />))
    .toContain('<span class="flow-select-value"></span>')
})
