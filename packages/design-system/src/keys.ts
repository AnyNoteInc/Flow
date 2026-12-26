import type { KeyboardEvent } from 'react'

type Pressed = Pick<KeyboardEvent, 'key' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'>

/** The item an arrow, Home or End leads to. Tabs (`x`) go round, a list (`y`) stops at its ends; shortcuts stay with the app. */
export function nextItem(event: Pressed, index: number, count: number, axis: 'x' | 'y') {
  if (!count || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return undefined
  if (event.key === 'Home') return 0
  if (event.key === 'End') return count - 1
  const [back, forward] = axis === 'x' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown']
  if (event.key !== back && event.key !== forward) return undefined
  const next = index + (event.key === forward ? 1 : -1)
  return axis === 'x' ? (next + count) % count : Math.min(Math.max(next, 0), count - 1)
}
