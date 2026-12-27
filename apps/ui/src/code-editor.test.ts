import { insertNewlineAndIndent } from '@codemirror/commands'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { expect, it } from 'vitest'
import { lineEnds } from './code-editor'

const stateOf = (doc: string) => EditorState.create({ doc, extensions: lineEnds(doc) })
const crlf = 'один\r\nдва\r\n\r\nтри\r\n'

it('gives a file back with its own line ends and byte order mark, before and after an edit (S8-12, bug 2)', () => {
  for (const text of ['', 'один', 'один\nдва\n', crlf, '\ufeff' + crlf, 'a\r\nb\nc\r\n', 'a\rb\rc', 'a\r\r\nb\r\n']) {
    const state = stateOf(text)
    expect(state.sliceDoc()).toBe(text)
    expect(state.update({ changes: { from: 0, insert: 'x' } }).state.sliceDoc()).toBe('x' + text)
  }
  // A new line is one of the file's own.
  const lined = (text: string) => {
    let state = stateOf(text)
    insertNewlineAndIndent({ state, dispatch: transaction => { state = transaction.state } })
    return state.sliceDoc()
  }
  expect(lined(crlf)).toBe('\r\n' + crlf)
  expect(lined('a\r\nb\nc')).toBe('\na\r\nb\nc')
})

it('puts pasted lines in with the line ends of the file', () => {
  const pasted = (doc: string, text: string) => {
    const state = stateOf(doc)
    return state.facet(EditorView.clipboardInputFilter).reduce((value, filter) => filter(value, state), text)
  }
  expect(pasted(crlf, 'a\nb\r\nc\rd')).toBe('a\r\nb\r\nc\r\nd')
  expect(pasted('a\n', 'a\r\nb')).toBe('a\nb')
})
