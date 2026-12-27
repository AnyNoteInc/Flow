import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import {
  Button, Dialog, Empty, Field, ListDetail, NavigationLink, Notice, Option, OptionGroup, Row, Rows, SearchSelect, Segmented, Select, Switch, TabPanel, Tabs, Textarea,
} from './index.js'
import { nextItem } from './keys.js'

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

it('marks the open tab of a section by its address and keeps the count out of the name', () => {
  const html = renderToStaticMarkup(<Tabs label="Раздел «Входящие»" selected="inbox" items={[
    { id: 'inbox', label: 'Ждут решения', href: '#/inbox', badge: 3 }, { id: 'history', label: 'История', href: '#/inbox/history', badge: 0 },
  ]} />)
  expect(html).toContain('<nav class="flow-tabs " aria-label="Раздел «Входящие»">')
  expect(html).toContain('href="#/inbox" aria-current="page" aria-label="Ждут решения" aria-description="Ожидают решения 3">')
  expect(html).toContain('<a class="flow-tab" href="#/inbox/history">История</a>')
  expect(html).not.toContain('role="tab"')
})

it('ties the tabs to their panel and leaves one stop for the keyboard', () => {
  const items = [{ id: 'code', label: 'Код' }, { id: 'history', label: 'История' }] as const
  const render = (selected?: 'code' | 'history') => renderToStaticMarkup(<Tabs label="Репозиторий" items={items} selected={selected} onSelect={() => {}} panel="repo" />)
  const html = render('history')
  expect(html).toContain('role="tablist" aria-label="Репозиторий"')
  expect(html).toContain('id="repo-code" aria-selected="false" aria-controls="repo" tabindex="-1"')
  expect(html).toContain('id="repo-history" aria-selected="true" aria-controls="repo" tabindex="0"')
  expect(render()).toContain('id="repo-code" aria-selected="false" aria-controls="repo" tabindex="0"')
  expect(renderToStaticMarkup(<TabPanel id="repo" tab="history">Коммиты</TabPanel>))
    .toBe('<div id="repo" role="tabpanel" aria-labelledby="repo-history">Коммиты</div>')
})

it('moves by arrows: tabs go round, a list stops at its ends, shortcuts pass by', () => {
  const press = (key: string, more = {}) => ({ key, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...more })
  expect(['ArrowRight', 'ArrowLeft', 'Home', 'End', 'ArrowDown', 'a'].map(key => nextItem(press(key), 2, 3, 'x'))).toEqual([0, 1, 0, 2, undefined, undefined])
  expect(nextItem(press('ArrowLeft'), 0, 3, 'x')).toBe(2)
  expect(['ArrowDown', 'ArrowUp', 'Home', 'End', 'ArrowRight'].map(key => nextItem(press(key), 2, 3, 'y'))).toEqual([2, 1, 0, 2, undefined])
  expect(nextItem(press('ArrowUp'), 0, 3, 'y')).toBe(0)
  for (const held of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey']) expect(nextItem(press('ArrowRight', { [held]: true }), 0, 3, 'x')).toBeUndefined()
  expect(nextItem(press('Home'), 0, 0, 'y')).toBeUndefined()
})

it('shows which of the short choices is pressed', () => {
  const html = renderToStaticMarkup(<Segmented label="Тема" value="dark" onChange={() => {}} options={[{ value: 'light', label: 'Светлая' }, { value: 'dark', label: 'Тёмная' }]} />)
  expect(html).toContain('role="group" aria-label="Тема"')
  expect(html).toContain('aria-pressed="false">Светлая')
  expect(html).toContain('aria-pressed="true">Тёмная')
})

it('names a switch by its label and describes it by the hint', () => {
  const html = renderToStaticMarkup(<Switch label="Автозапуск" hint="При входе в систему" checked onChange={() => {}} />)
  const [, hint] = html.match(/<small id="([^"]+)">При входе в систему<\/small>/)!
  expect(html).toContain('role="switch" aria-label="Автозапуск" aria-describedby="' + hint + '" checked=""')
  const plain = renderToStaticMarkup(<Switch label="Автозапуск" onChange={() => {}} />)
  expect(plain).not.toMatch(/<small|aria-describedby|checked/)
})

it('groups rows under their title and draws nothing for a missing hint', () => {
  const html = renderToStaticMarkup(<Rows title="Клавиши"><Row label="Быстрый переход"><Button>⌘K</Button></Row></Rows>)
  const [, title] = html.match(/role="group" aria-labelledby="([^"]+)"/)!
  expect(html).toContain('<h3 id="' + title + '">Клавиши</h3><div class="flow-row"><span>Быстрый переход</span><button')
  expect(renderToStaticMarkup(<Rows><Row label="Язык" hint="Для всех окон" /></Rows>))
    .toBe('<div class="flow-rows"><div class="flow-row"><span>Язык<small>Для всех окон</small></span></div></div>')
})

it('reads an error out at once and other notices when there is time', () => {
  const error = renderToStaticMarkup(<Notice kind="error" action={<Button variant="text">Повторить</Button>}>Сервер не отвечает.</Notice>)
  expect(error).toMatch(/^<div class="flow-notice" data-kind="error" role="alert"><svg[^>]*aria-hidden="true">.*<p>Сервер не отвечает.<\/p><button/)
  for (const kind of ['info', 'warning'] as const) expect(renderToStaticMarkup(<Notice kind={kind}>Готово</Notice>)).toContain('data-kind="' + kind + '" role="status"')
  expect(renderToStaticMarkup(<Empty>Пока нет заметок.</Empty>)).toBe('<div class="flow-empty"><p>Пока нет заметок.</p></div>')
})

it('lays out a list with the chosen item and its details', () => {
  const items = [{ id: 'docs', label: 'docs', state: 'Включён', note: '2 процесса' }, { id: 'tracker', label: 'tracker' }]
  const render = (selected?: string, list = items) => renderToStaticMarkup(
    <ListDetail label="Серверы" items={list} selected={selected} onSelect={() => {}} empty={<Empty>Серверов нет.</Empty>}>Права</ListDetail>)
  const html = render('tracker')
  expect(html).toContain('role="listbox" aria-label="Серверы"')
  expect(html).toContain('aria-selected="false" data-item="docs" tabindex="-1"><span>docs</span>Включён<small>2 процесса</small>')
  expect(html).toContain('aria-selected="true" data-item="tracker" tabindex="0"><span>tracker</span></li>')
  expect(html).toContain('<section class="flow-detail" aria-label="Сведения">Права</section>')
  // An item that is gone leaves nothing chosen, and the keyboard still gets into the list.
  expect(render('gone')).toContain('aria-selected="false" data-item="docs" tabindex="0"')
  expect(render('docs', [])).toMatch(/<\/header><div class="flow-empty"><p>Серверов нет.<\/p><\/div><\/nav>/)
})

it('is a dialog with a name, a cross only without actions, and a form that a stray press does not close', () => {
  const plain = renderToStaticMarkup(<Dialog title="Снимок" onClose={() => {}}>Картинка</Dialog>)
  const [, title] = plain.match(/aria-labelledby="([^"]+)" closedby="any"/)!
  expect(plain).toContain('<div><h2 id="' + title + '">Снимок</h2>')
  expect(plain).toContain('aria-label="Закрыть"')
  const form = renderToStaticMarkup(<Dialog title="Наблюдение" onClose={() => {}} onSubmit={() => {}} actions={<Button type="submit">Сохранить</Button>}><Textarea aria-label="Текст" /></Dialog>)
  expect(form).toMatch(/closedby="closerequest"><form>.*<textarea class="flow-field flow-textarea " rows="3" aria-label="Текст"><\/textarea><\/div><footer><button.*<\/footer><\/form><\/dialog>$/)
  expect(form).not.toContain('aria-label="Закрыть"')
  expect(renderToStaticMarkup(<Dialog title="Удаляем" busy onClose={() => {}}>Подождите</Dialog>)).toMatch(/closedby="none".*<button[^>]* disabled=""/)
})
