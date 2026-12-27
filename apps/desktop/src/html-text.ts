// S8-10: the text of a page for an observation, without running anything of it. A page is a stranger's: whatever is wrong
// with its markup, the answer is some text, never an error or a long search.
const named: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ', shy: '', zwnj: '', zwj: '', laquo: '«', raquo: '»', ldquo: '“', rdquo: '”',
  lsquo: '‘', rsquo: '’', bdquo: '„', mdash: '—', ndash: '–', minus: '−', hellip: '…', middot: '·', bull: '•', copy: '©', reg: '®', trade: '™', times: '×',
  deg: '°', euro: '€', pound: '£', yen: '¥', cent: '¢', sect: '§', para: '¶', larr: '←', rarr: '→', uarr: '↑', darr: '↓', plusmn: '±', frac12: '½',
};
export function decodeEntities(text: string) {
  return text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z][a-z0-9]{1,30}));?/gi, (whole, decimal?: string, hex?: string, name?: string) => {
    if (name) return Object.hasOwn(named, name) ? named[name]! : Object.hasOwn(named, name.toLowerCase()) ? named[name.toLowerCase()]! : whole;
    const code = decimal ? Number(decimal) : parseInt(hex!, 16);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '';
  });
}
/** Their content is no text of the page. */
const silent = new Set(['script', 'style', 'noscript', 'template', 'svg', 'iframe', 'object', 'math', 'select', 'textarea', 'head']);
/** Nothing inside these is markup, so only their own end tag ends them. */
const raw = new Set(['script', 'style', 'textarea', 'title']);
const blocks = new Set(['address', 'article', 'aside', 'blockquote', 'br', 'button', 'caption', 'dd', 'details', 'dialog', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure',
  'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'label', 'legend', 'li', 'main', 'nav', 'ol', 'option', 'p', 'pre', 'section', 'summary', 'table', 'tbody', 'tfoot', 'thead', 'tr', 'ul']);
const cells = new Set(['td', 'th']);
const space = (text: string) => text.replace(/[\p{Cc}\p{Zs}\u200b\ufeff]+/gu, ' ');

export interface PageText { title: string; text: string; /** The page asks for a password: it may be a sign-in in place of what was asked for. */ password: boolean; scripts: boolean }
export function htmlText(html: string): PageText {
  const out: string[] = [];
  let title = '', password = false, scripts = false, skip: string | undefined, depth = 0, at = 0;
  const lower = html.toLowerCase();
  while (at < html.length) {
    const open = html.indexOf('<', at);
    if (open < 0) { if (!skip) out.push(space(html.slice(at))); break; }
    if (open > at && !skip) out.push(space(html.slice(at, open)));
    if (html.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4);
      if (end < 0) break;
      at = end + 3;
      continue;
    }
    const match = /^<(\/?)([a-z][a-z0-9-]*)|^<[!?]/i.exec(html.slice(open, open + 60));
    if (!match) { if (!skip) out.push('<'); at = open + 1; continue; }
    const end = tagEnd(html, open + match[0].length);
    at = end + 1;
    const name = match[2]?.toLowerCase();
    if (!name) continue;
    const closing = match[1] === '/', attributes = html.slice(open + match[0].length, end);
    if (!closing && name === 'input' && /\btype\s*=\s*["']?password/i.test(attributes)) password = true;
    if (!closing && name === 'script') scripts = true;
    if (!closing && raw.has(name)) {
      const close = lower.indexOf('</' + name, at);
      const content = html.slice(at, close < 0 ? html.length : close);
      if (name === 'title' && !title && (!skip || skip === 'head')) title = space(decodeEntities(content)).trim().slice(0, 300);
      at = close < 0 ? html.length : tagEnd(html, close) + 1;
      continue;
    }
    if (skip) {
      // A page without the end of its <head> still has a body.
      if (name === skip) { depth += closing ? -1 : attributes.endsWith('/') ? 0 : 1; if (depth <= 0) skip = undefined; }
      else if (skip === 'head' && name === 'body') skip = undefined;
      continue;
    }
    if (silent.has(name)) { if (!closing && !attributes.endsWith('/')) { skip = name; depth = 1; } continue; }
    if (!closing && hiddenTag(attributes) && !blocksVoid.has(name)) { skip = name; depth = 1; continue; }
    if (cells.has(name)) out.push(closing ? ' ' : ' | ');
    else if (blocks.has(name)) out.push('\n');
  }
  const text = decodeEntities(out.join('')).split('\n').map(line => withoutEdges(space(line))).filter(Boolean).join('\n');
  return { title, text, password, scripts };
}
/** Without the marks of empty cells at both ends: a pattern for them takes exponential time on a row of many. */
function withoutEdges(line: string) {
  let from = 0, to = line.length;
  while (from < to && ' |'.includes(line[from]!)) from++;
  while (to > from && ' |'.includes(line[to - 1]!)) to--;
  return line.slice(from, to).trim();
}
const blocksVoid = new Set(['br', 'hr', 'input', 'img', 'link', 'meta', 'area', 'base', 'col', 'embed', 'source', 'track', 'wbr']);
/** `hidden` as an attribute of its own, not inside a value such as `class="hidden"`. */
const hiddenTag = (attributes: string) => attributes.length < 4096 && /(?:^|\s)hidden(?:\s*=\s*(?:""|''|["']?hidden["']?))?(?=\s|\/?$)/i.test(attributes.replace(/=\s*(?:"[^"]*"|'[^']*')/g, value => /hidden|""|''/i.test(value) ? value.replace(/\s/g, '_') : '='));
function tagEnd(html: string, from: number) {
  let quote = '';
  for (let i = from; i < html.length; i++) {
    const char = html[i]!;
    if (quote) { if (char === quote) quote = ''; } else if (char === '"' || char === "'") { if (html[i - 1] === '=' || /=\s*$/.test(html.slice(Math.max(0, i - 8), i))) quote = char; }
    else if (char === '>') return i;
  }
  return html.length;
}
/** The bytes of a page in its own encoding: the header first, then what the page says about itself. */
export function decodeBody(body: Uint8Array, type: string) {
  const own = /charset\s*=\s*["']?([\w-]{2,40})/i;
  const label = own.exec(type)?.[1] ?? own.exec(new TextDecoder('latin1').decode(body.subarray(0, 2048)))?.[1] ?? 'utf-8';
  try { return new TextDecoder(label).decode(body); } catch { return new TextDecoder().decode(body); }
}
