import { useEffect, useRef } from 'react'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search'
import { EditorState } from '@codemirror/state'
import { drawSelection, EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from '@codemirror/view'

// S7-11: the file editor of a branch. The page forbids <style> elements, and CodeMirror uses constructed style sheets
// only inside a shadow root: the editor lives in one. Its colours are the app's CSS variables, which reach inside.
// The text is set once: a new file or version gets a new editor.
const theme = EditorView.theme({
  '&': { height: '100%', maxHeight: '60vh', color: 'var(--text)', backgroundColor: 'transparent' },
  '&.cm-focused': { outline: '2px solid var(--primary)', outlineOffset: '-2px' },
  '.cm-scroller': { fontFamily: 'var(--font-code)', fontSize: '13px', lineHeight: '20px' },
  '.cm-gutters': { borderRight: '1px solid var(--border-light)', backgroundColor: 'var(--md-sys-color-surface-container-low, var(--surface))', color: 'var(--secondary)' },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'var(--fill-hover)' },
  '.cm-content': { caretColor: 'var(--primary)' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--primary)' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground': { backgroundColor: 'color-mix(in srgb, var(--primary) 24%, transparent)' },
  '.cm-selectionMatch': { backgroundColor: 'color-mix(in srgb, var(--primary) 14%, transparent)' },
  '.cm-searchMatch': { backgroundColor: 'color-mix(in srgb, var(--primary) 30%, transparent)' },
  '.cm-panels': { backgroundColor: 'var(--md-sys-color-surface-container)', color: 'var(--text)', borderColor: 'var(--border)' },
  '.cm-panel input, .cm-panel button, .cm-panel label': { font: 'var(--body-small)', color: 'var(--text)' },
  '.cm-textfield': { border: '1px solid var(--border)', borderRadius: '4px', backgroundColor: 'var(--surface)' },
  '.cm-button': { border: '1px solid var(--border)', borderRadius: '4px', backgroundImage: 'none', backgroundColor: 'var(--surface)' },
})
export function CodeEditor({ text, label, readOnly = false, onChange }: {
  text: string; label: string; readOnly?: boolean; onChange?: (text: string) => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const change = useRef(onChange)
  useEffect(() => { change.current = onChange }, [onChange])
  useEffect(() => {
    const shadow = host.current!.shadowRoot ?? host.current!.attachShadow({ mode: 'open' })
    const parent = document.createElement('div')
    parent.className = 'code-editor-body'
    shadow.replaceChildren(parent)
    const view = new EditorView({
      root: shadow,
      parent,
      state: EditorState.create({
        doc: text,
        extensions: [
          theme, lineNumbers(), highlightActiveLineGutter(), history(), drawSelection(), highlightActiveLine(), highlightSelectionMatches(),
          // Tab indents; Escape and then Tab leaves the editor, as CodeMirror documents.
          keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
          EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly),
          EditorView.contentAttributes.of({ 'aria-label': label, spellcheck: 'false', autocorrect: 'off', autocapitalize: 'off' }),
          EditorView.updateListener.of(update => { if (update.docChanged) change.current?.(update.state.doc.toString()) }),
        ],
      }),
    })
    return () => { view.destroy(); parent.remove() }
    // The editor is made once per text: the caller keys it by file and version.
  }, [])
  return <div className="code-editor" ref={host} />
}
