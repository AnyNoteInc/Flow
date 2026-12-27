import { expect, it } from 'vitest'
import { findLanguage, highlight, maxHighlight } from './highlight'

it('gives code the colours of its language and keeps its text', async () => {
  const text = 'const total = 1 // сумма\nreturn "готово"\n'
  const tokens = await highlight(text, { name: 'ts' })
  expect(tokens?.map(token => token.text).join('')).toBe(text)
  expect(tokens).toContainEqual({ text: 'const', kind: 'tok-keyword' })
  expect(tokens?.find(token => token.text === '"готово"')?.kind).toBe('tok-string')
  expect(await highlight(text, { name: 'нет такого' })).toBeUndefined()
  expect(await highlight('a'.repeat(maxHighlight + 1), { name: 'ts' })).toBeUndefined()
})

it('knows the language of a file by its name', () => {
  expect(findLanguage({ path: 'src/app.tsx' })?.name).toBe('TSX')
  expect(findLanguage({ path: 'deploy/Dockerfile' })?.name).toBe('Dockerfile')
  expect(findLanguage({ path: 'README' })).toBeUndefined()
})
