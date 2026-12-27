import type { ObservationSubject } from '@flow/shared'
import { expect, it } from 'vitest'
import { toolArguments, toolInputs } from './observation-subject'
import { choiceOf, factsLine, lastValue, nearTime, paceText, readingLine, ruleChoices, seriesNames, typedNumber } from './observation-text'

const pull: ObservationSubject = { kind: 'github', item: 'pull', repository: 'team/app', ref: '17' }
const page: ObservationSubject = { kind: 'page', url: 'https://example.test/', login: false }

it('offers only what can still happen to the thing that was read', () => {
  const ids = (facts?: Record<string, string>) => ruleChoices(pull, { facts }).map(item => item.id)
  expect(ids()).toContain('checks-success')
  expect(ids({ state: 'open', checks: 'success' })).not.toContain('checks-success')
  expect(ids({ state: 'open', checks: 'success' })).toContain('checks-failure')
  expect(ruleChoices(pull, { words: false }).some(item => item.ask === 'words')).toBe(false)
  expect(ruleChoices(page).map(item => item.id)).toEqual(['changed', 'contains', 'gone', 'number', 'words'])
})
it('finds the choice of a saved condition', () => {
  const choices = ruleChoices(pull)
  expect(choiceOf({ kind: 'status', fact: 'state', is: 'merged' }, choices)).toBe('state-merged')
  expect(choiceOf({ kind: 'words', text: 'назвали дату' }, choices)).toBe('words')
  expect(choiceOf({ kind: 'contains', text: 'Готово', gone: true }, ruleChoices(page))).toBe('gone')
})
it('speaks about readings, numbers and time in Russian', () => {
  expect(factsLine({ state: 'open', checks: 'success', updated: '2026-12-27T10:00:00Z' })).toBe('открыт · проверки прошли')
  expect(readingLine({ facts: {}, start: 'Цена\n\n 120 ₽ ' })).toBe('Цена · 120 ₽')
  expect(readingLine({ facts: { size: 29 }, start: 'Отчёт за ноябрь\n' })).toBe('29 байт · Отчёт за ноябрь')
  expect(lastValue({ subject: pull, rule: { kind: 'changed' }, last: { title: 'Запрос', value: 'open', at: '2026-12-27T10:00:00Z' } })).toBe('открыт')
  expect([paceText(1), paceText(5), paceText(60), paceText(180), paceText(1440)]).toEqual(['раз в минуту', 'раз в 5 минут', 'раз в час', 'раз в 3 часа', 'раз в день'])
  const now = Date.parse('2026-12-27T10:00:00Z')
  expect(nearTime('2026-12-27T09:55:00Z', now)).toBe('5 минут назад')
  expect(nearTime('2026-12-27T10:10:00Z', now)).toBe('через 10 минут')
  expect([typedNumber('1 234,5'), typedNumber('−3'), typedNumber('12 %'), typedNumber('')]).toEqual([1234.5, -3, undefined, undefined])
  expect(seriesNames('checkout: 0,42\npayments: 1\nбез числа')).toEqual(['checkout', 'payments'])
})
it('turns the schema of a tool into fields and the fields into its data', () => {
  const inputs = toolInputs({ properties: { note: { type: 'string' }, id: { type: 'integer', description: 'Номер' }, mode: { enum: ['a', 'b'] }, tags: { type: 'array' } }, required: ['id'] })
  expect(inputs.map(({ name, type }) => [name, type])).toEqual([['id', 'number'], ['note', 'text'], ['mode', 'text'], ['tags', 'json']])
  expect(toolArguments(inputs, {})).toBeUndefined()
  expect(toolArguments(inputs, { id: 'семь' })).toBeUndefined()
  const open = toolInputs({ type: 'object', properties: {}, additionalProperties: true })
  expect(toolArguments(open, {})).toEqual({})
  expect(toolArguments(open, { '': '{"query": "x"}' })).toEqual({ query: 'x' })
  expect(toolArguments(open, { '': '[1]' })).toBeUndefined()
  expect(toolInputs({ type: 'object', properties: {}, additionalProperties: false })).toEqual([])
  expect(toolArguments(inputs, { id: '7', tags: '["x"]' })).toEqual({ id: 7, tags: ['x'] })
})
