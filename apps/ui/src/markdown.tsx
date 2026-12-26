import { memo, useContext, useEffect, useState, type ReactNode } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Button } from '@flow/design-system'
import { Check, Copy } from './icons'
import { Diagram } from './diagram'
import { OpenAddress } from './open-address'
import type { Token } from './highlight'
import './code.css'
import './markdown.css'

// S8-02: answers of agents, notes and descriptions are Markdown. HTML in them stays text, pictures are not loaded
// and a link opens only in the built-in browser, after a click: a text never makes the window ask the network.

export function webAddress(value?: string) {
  try {
    const url = new URL(value ?? '')
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url : undefined
  } catch { return undefined }
}

/** The text of a link may name one site and lead to another. Then the real one is shown too. */
export function misleading(text: string, url: URL) {
  const named = /^\s*(?:https?:\/\/)?((?:[\p{L}\p{N}-]+\.)+\p{L}{2,})(?:[/:?#]|\s*$)/iu.exec(text)?.[1]
  // The parser writes a name in national letters the same way the address itself has it.
  const host = named && webAddress('https://' + named)?.hostname
  return !!host && host.replace(/^www\./, '') !== url.hostname.replace(/^www\./, '')
}

type Node = { type: string; value?: string; tagName?: string; properties?: { className?: unknown }; children?: Node[] }
const textOf = (node?: Node): string => node ? node.value ?? node.children?.map(textOf).join('') ?? '' : ''

function Link({ href, node, children }: { href?: string; node?: unknown; children?: ReactNode }) {
  const open = useContext(OpenAddress)
  const url = webAddress(href)
  if (!url) return <span title={href}>{children}</span>
  const real = misleading(textOf(node as Node), url) && <small> ({url.hostname})</small>
  return open ? <a href={url.href} title={url.href} onClick={event => { event.preventDefault(); open(url.href) }}>{children}{real}</a> :
    <span className="markdown-address" title={url.href}>{children}{real}</span>
}

/** Copying needs a click and asks nothing of the system clipboard's permission, which this window does not have. */
export function copyText(text: string) {
  const fill = (event: ClipboardEvent) => { event.preventDefault(); event.clipboardData?.setData('text/plain', text) }
  document.addEventListener('copy', fill, { once: true, capture: true })
  try { return document.execCommand('copy') } finally { document.removeEventListener('copy', fill, { capture: true }) }
}

/** The text with the colours of its language; plain until the language is loaded, and for good when there is none. */
export function Highlighted({ text, name, path }: { text: string; name?: string; path?: string }) {
  const [drawn, setDrawn] = useState<{ text: string; tokens: Token[] }>()
  useEffect(() => {
    if (!name && !path) return
    let active = true
    void import('./highlight').then(({ highlight }) => highlight(text, { name, path }))
      .then(tokens => { if (active && tokens) setDrawn({ text, tokens }) }, () => { /* The plain text stays. */ })
    return () => { active = false }
  }, [text, name, path])
  if (drawn?.text !== text) return text
  return drawn.tokens.map((token, index) => token.kind ? <span key={index} className={token.kind}>{token.text}</span> : token.text)
}

function Code({ language, text }: { language: string; text: string }) {
  const [copied, setCopied] = useState(false)
  return <figure className="markdown-code">
    <figcaption>
      <span>{language || 'текст'}</span>
      <Button variant="icon" aria-label={copied ? 'Скопировано' : 'Скопировать код'} title={copied ? 'Скопировано' : 'Скопировать'}
        onClick={() => { if (copyText(text)) { setCopied(true); setTimeout(() => setCopied(false), 1500) } }}>
        {copied ? <Check size={18} /> : <Copy size={18} />}</Button>
    </figcaption>
    <pre tabIndex={0}><code><Highlighted text={text} name={language} /></code></pre>
  </figure>
}

const components: Components = {
  a: Link,
  img: ({ src, alt }) => <Link href={typeof src === 'string' ? src : undefined}>{'Изображение' + (alt ? ': ' + alt : '')}</Link>,
  pre({ node }) {
    const code = (node as unknown as Node).children?.[0]
    const classes = code?.properties?.className
    const language = Array.isArray(classes) ? classes.map(String).find(name => name.startsWith('language-'))?.slice(9) ?? '' : ''
    const text = textOf(code).replace(/\n$/, '')
    return language === 'mermaid' ? <Diagram code={text} /> : <Code language={language} text={text} />
  },
  table: ({ children }) => <div className="markdown-table" tabIndex={0} role="region" aria-label="Таблица"><table>{children}</table></div>,
  // The page has its own headings: those of a text come below them.
  h1: ({ children }) => <h3 data-level="1">{children}</h3>,
  h2: ({ children }) => <h4 data-level="2">{children}</h4>,
  h3: ({ children }) => <h5 data-level="3">{children}</h5>,
  h4: ({ children }) => <h6>{children}</h6>,
  h5: ({ children }) => <h6>{children}</h6>,
}

/** Models write `<br>` in cells of a table. It is the only HTML that means something here. */
function lineBreaks() {
  const walk = (node: Node) => {
    node.children?.forEach((child, index) => {
      if (child.type === 'html' && /^<br\s*\/?>$/i.test(child.value ?? '')) node.children![index] = { type: 'break' }
      else walk(child)
    })
  }
  return (tree: unknown) => walk(tree as Node)
}
/** S8-12: a README keeps badges and layout in HTML. There it is left out instead of shown as text. */
function withoutHtml() {
  const walk = (node: Node) => { node.children = node.children?.filter(child => child.type !== 'html'); node.children?.forEach(walk) }
  return (tree: unknown) => walk(tree as Node)
}
const plugins = [remarkGfm, lineBreaks], plain = [remarkGfm, lineBreaks, withoutHtml]
/** A longer text, or one nested deeper than anyone writes, is shown as it is: reading it would hold the window. */
export const maxMarkdown = 40_000
const tooDeep = /^(?:[ \t]*(?:>|[-+*][ \t]|\d{1,9}[.)][ \t])){24}/m

function read(text: string, html: boolean) {
  if (text.length > maxMarkdown || tooDeep.test(text)) return undefined
  // Called as a function, so that a text the parser cannot take falls back here instead of closing the page.
  try { return ReactMarkdown({ children: text, remarkPlugins: html ? plugins : plain, components, urlTransform: url => url }) } catch { return undefined }
}
export const Markdown = memo(function Markdown({ text, html = true }: { text: string; html?: boolean }) {
  return <div className="markdown">{read(text, html) ?? <p className="markdown-plain">{text}</p>}</div>
})
