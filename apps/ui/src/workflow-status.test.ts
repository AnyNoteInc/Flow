import { expect, it } from 'vitest'
import { recordedStep } from './workflow-status'

it('never attributes dispatch to a user node with a built-in name', () => {
  const item = { kind: 'dispatch' } as const
  const run = [{ kind: 'agent', nodeId: 'one' } as const, item]
  expect(recordedStep(run, 'dispatch', true)).toBeUndefined()
  expect(recordedStep(run, 'ack', true)).toBeUndefined()
  expect(recordedStep(run, 'ack', false)).toBe(item)
  expect(recordedStep(run, 'one', true)).toBe(run[0])
})
