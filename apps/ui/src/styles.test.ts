import { expect, it } from 'vitest'
import design from '@flow/design-system/styles.css?raw'

// S8-14: sizes and colours come from the tokens of the design system. What is left of the old ones is counted here:
// the numbers only go down, and a file without any leaves the list.
const rawSizes = {
  'activity.css': 1, 'chat.css': 18, 'comm-screen.css': 2, 'connections.css': 1, 'extensions.css': 1, 'inbox.css': 4, 'logs.css': 4, 'markdown.css': 3,
  'overview.css': 2, 'profile-editor.css': 2, 'repos.css': 5, 'schedule.css': 1, 'settings.css': 16, 'watches.css': 1,
}
// A page of the built-in browser lies on white, as in any browser.
const rawColours = { 'chat.css': 1 }

const styles = { 'design-system': design, ...import.meta.glob<string>('./*.css', { query: '?raw', import: 'default', eager: true }) }
const code = Object.values(import.meta.glob<string>(['./*.ts', './*.tsx'], { query: '?raw', import: 'default', eager: true })).join('\n')
const sheets = Object.entries(styles).map(([path, text]) => ({ name: path.replace('./', ''), text: text.replace(/\/\*[\s\S]*?\*\//g, '') }))

const declarations = (text: string) => [...text.matchAll(/([\w-]+)\s*:\s*([^;{}]+)(?=[;}])/g)].map(([, property, value]) => ({ property: property!, value: value! }))
function count(broken: (sheet: string, property: string, value: string) => boolean) {
  const found = sheets.map(({ name, text }) => [name, declarations(text).filter(({ property, value }) => broken(name, property, value)).length] as const)
  return Object.fromEntries(found.filter(([, number]) => number > 0))
}

it('uses only custom properties that exist', () => {
  // Base UI measures these for its popups.
  const defined = new Set(['--anchor-width', '--available-width', '--available-height'])
  for (const { text } of sheets) for (const { property } of declarations(text)) defined.add(property)
  for (const [, name] of code.matchAll(/['"](--[a-z][\w-]*)['"]/g)) defined.add(name!)
  const used = [...sheets, { name: 'code', text: code }].flatMap(({ name, text }) => [...text.matchAll(/var\((--[\w-]+)/g)].map(([, property]) => name + ' ' + property))
  expect(used.filter(use => !defined.has(use.split(' ')[1]!))).toEqual([])
})

it('takes sizes of text from the tokens', () => {
  expect(count((_, property, value) => (property === 'font-size' || property === 'font') && /\d(px|rem|em|%)/.test(value))).toEqual(rawSizes)
})

it('takes colours from the tokens, except the palette of the terminal', () => {
  expect(count((sheet, property, value) => !property.startsWith(sheet === 'design-system' ? '--' : '--term-') && /#[0-9a-f]{3,8}\b/i.test(value))).toEqual(rawColours)
})
