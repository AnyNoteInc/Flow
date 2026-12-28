import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { offered, Transcript } from './chat-routes'

it('offers one chat outside the training profile, whose recordings have a route each', () => {
  expect(offered(true).map(([, name]) => name)).toEqual(['Чат'])
  const replay = offered(false).map(([, name]) => name)
  expect(replay).toContain('Вопросы по коду')
  expect(replay).not.toContain('Чат с MCP')
})

it('tells a decision of the person from a message, and folds a long list', () => {
  const show = (text: string) => renderToStaticMarkup(<Transcript generation={1} messages={[{ role: 'user', text, decision: true }]} />)
  expect(show('Человек отклонил: «Удалить письмо». Не делай этого.')).toMatch(/Ваше решение.*<p>Человек отклонил/)
  expect(show('Человек разрешил:\n' + Array.from({ length: 9 }, (_, i) => '- Письмо ' + i).join('\n'))).toMatch(/<details><summary>Человек разрешил:<\/summary>/)
})
