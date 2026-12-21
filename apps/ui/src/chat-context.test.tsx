import { expect, it } from 'vitest'
import { switchModel, usageText } from './chat-context'
import { diffLines } from './chat-panel'

const models = [
  { id: 'gpt-a', name: 'A', isDefault: true, efforts: ['low', 'medium', 'high'], effort: 'medium' },
  { id: 'gpt-b', name: 'B', isDefault: false, efforts: ['high', 'xhigh'], effort: 'high' },
  { id: 'gpt-c', name: 'C', isDefault: false, efforts: [] },
]
it('keeps the effort when the next model has it and takes the default of the model otherwise', () => {
  expect(switchModel(models, 'gpt-b', 'high')).toEqual({ model: 'gpt-b', effort: 'high' })
  expect(switchModel(models, 'gpt-b', 'low')).toEqual({ model: 'gpt-b', effort: 'high' })
  expect(switchModel(models, 'gpt-a')).toEqual({ model: 'gpt-a', effort: 'medium' })
  expect(switchModel(models, 'gpt-c', 'high')).toEqual({ model: 'gpt-c' })
})
it('shows the context in thousands, with the window only when Codex names it', () => {
  expect(usageText({ tokens: 62_300, window: 272_000 })).toBe('62 тыс. из 272 тыс. токенов')
  expect(usageText({ tokens: 900 })).toBe('900 токенов')
})
it('tells the lines of a diff apart without taking file headers for changes', () => {
  expect(diffLines('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n same\n').map(row => row.kind))
    .toEqual(['meta', 'meta', 'meta', 'hunk', 'removed', 'added', 'context'])
})
