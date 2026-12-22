import { Terminal } from '@xterm/headless'
import { expect, it } from 'vitest'
import { keyInput, lineRuns, paletteColor } from './terminal'

const key = (key: string, extra: Partial<{ code: string; ctrlKey: boolean; altKey: boolean; metaKey: boolean; shiftKey: boolean }> = {}) =>
  ({ key, code: '', ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, ...extra })

it('sends the keys a shell expects and leaves text and Command combinations alone', () => {
  expect(keyInput(key('Enter'))).toBe('\r')
  expect(keyInput(key('Backspace'))).toBe('\x7f')
  expect(keyInput(key('Tab', { shiftKey: true }))).toBe('\x1b[Z')
  expect(keyInput(key('ArrowUp'))).toBe('\x1b[A')
  expect(keyInput(key('ArrowUp'), true)).toBe('\x1bOA')
  expect(keyInput(key('ArrowLeft', { altKey: true }))).toBe('\x1b[1;3D')
  expect(keyInput(key('Delete'))).toBe('\x1b[3~')
  expect(keyInput(key('F1'))).toBe('\x1bOP')
  expect(keyInput(key('F5', { ctrlKey: true }))).toBe('\x1b[15;5~')
  // Ctrl+C stops a command in a Russian layout too.
  expect(keyInput(key('с', { code: 'KeyC', ctrlKey: true }))).toBe('\x03')
  expect(keyInput(key('d', { code: 'KeyD', ctrlKey: true }))).toBe('\x04')
  expect(keyInput(key('ж'))).toBeUndefined()
  expect(keyInput(key('v', { code: 'KeyV', metaKey: true }))).toBeUndefined()
})

it('draws a line as runs of the same look, with theme colours, extended colours and the cursor', async () => {
  const term = new Terminal({ cols: 12, rows: 2, allowProposedApi: true })
  await new Promise<void>(resolve => term.write('\x1b[31mred\x1b[0m \x1b[1;44mX\x1b[0m\x1b[38;5;208mo\x1b[38;2;1;2;3mr\x1b[7mi', resolve))
  const cell = term.buffer.active.getNullCell()
  const runs = lineRuns(term.buffer.active.getLine(0), 12, cell, 10)
  expect(runs).toEqual([
    { text: 'red', className: 'fc1' },
    { text: ' ' },
    { text: 'X', className: 'bc4 bold' },
    { text: 'o', style: { color: 'rgb(255, 135, 0)' } },
    { text: 'r', style: { color: '#010203' } },
    // Inverse: the default background becomes the text colour.
    { text: 'i', className: 'ifg', style: { backgroundColor: '#010203' } },
    { text: '  ' },
    { text: ' ', className: 'cursor' },
    { text: ' ' },
  ])
  term.dispose()
})

it('takes the 256 colours from the standard cube and grey ramp', () => {
  expect(paletteColor(16)).toBe('rgb(0, 0, 0)')
  expect(paletteColor(196)).toBe('rgb(255, 0, 0)')
  expect(paletteColor(232)).toBe('rgb(8, 8, 8)')
  expect(paletteColor(255)).toBe('rgb(238, 238, 238)')
})
