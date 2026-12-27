import { LanguageDescription } from '@codemirror/language'
import { languages } from '@codemirror/language-data'
import { classHighlighter, highlightCode } from '@lezer/highlight'

// S8-02: code of answers and files has the colours of the editor. This module and each language load when needed.
export type Token = { text: string; kind: string }
/** A longer text is shown without colours: it would hold the window while it is parsed and drawn. */
export const maxHighlight = 60_000

/** The language of a block of code by its name, or of a file by its path. */
export function findLanguage({ name, path }: { name?: string; path?: string }) {
  return (path ? LanguageDescription.matchFilename(languages, path.split('/').at(-1)!) : null) ??
    (name ? LanguageDescription.matchLanguageName(languages, name, false) : null) ?? undefined
}

export async function highlight(text: string, source: { name?: string; path?: string }): Promise<Token[] | undefined> {
  const found = text.length <= maxHighlight ? findLanguage(source) : undefined
  if (!found) return undefined
  const { language } = await found.load()
  const tokens: Token[] = []
  const put = (part: string, kind: string) => {
    const last = tokens.at(-1)
    if (last?.kind === kind) last.text += part
    else tokens.push({ text: part, kind })
  }
  highlightCode(text, language.parser.parse(text), classHighlighter, put, () => put('\n', ''))
  return tokens
}
