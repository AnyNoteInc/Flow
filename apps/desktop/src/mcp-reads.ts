import { ExternalReadError } from '@flow/mcp';
import { credentialLiteral, withoutCode, withoutInline } from '@flow/shared';

type Data = Record<string, unknown>;
const record = (item: unknown): item is Data => !!item && typeof item === 'object' && !Array.isArray(item);
const deny = () => new ExternalReadError('withheld');

/** What an agent sends to a server of the person: any parameters of its tool, but never a key (S8-06). */
export function readArguments(args: Data) {
  const text = JSON.stringify(args);
  if (Buffer.byteLength(text) > 48 * 1024 || credentialLiteral(text) || text.includes('$' + '{secret:')) throw new Error('Unsupported arguments');
  return args;
}

// MCP peers often return JSON as text, and put more JSON inside its strings. An escaped
// line break or quotation mark hides code and credentials from checks that read plain text.
const nesting = 6;
const escapes: Record<string, string> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

// Undoes one level of JSON escaping wherever it occurs, also outside a complete document.
function unescaped(text: string) {
  return text.replace(/\\(?:u([\da-fA-F]{4})|(["\\/bfnrt]))/g, (_, code: string | undefined, mark: string) =>
    code ? String.fromCharCode(parseInt(code, 16)) : escapes[mark] ?? mark);
}

// The end of the string which opens at a quotation mark. A raw line break ends an unfinished one.
function stringEnd(text: string, start: number) {
  let at = start + 1;
  while (at < text.length && !'"\n\r'.includes(text[at]!)) at += text[at] === '\\' && !'\n\r'.includes(text[at + 1] ?? '\n') ? 2 : 1;
  return at;
}

function decoded(raw: string) {
  try { return JSON.parse('"' + raw + '"') as string; } catch { return unescaped(raw); }
}

// Changes only the JSON strings that contain code. Numbers, spacing and every other string stay as they were,
// and a document is recognized after a heading, in a stream of lines or when its end is missing.
function cleanStrings(line: string, depth: number, whole: boolean) {
  let out = '', from = 0;
  for (let open = line.indexOf('"'); open >= 0; open = line.indexOf('"', open)) {
    // A quotation mark after a letter or a digit does not open a string. This keeps 5" from shifting all others.
    if (open && /[\p{L}\p{N}\\]/u.test(line[open - 1]!)) { open++; continue; }
    const end = stringEnd(line, open);
    const value = decoded(line.slice(open + 1, end));
    // Quoted words in prose or in a query, such as "500|502", are not separate texts unless they hide a line or a string.
    if (whole || /[\n"]/.test(value) || /"\s*:\s*$/.test(line.slice(Math.max(0, open - 16), open))) {
      const clean = excerpt(value, depth + 1);
      if (clean !== value) {
        out += line.slice(from, open + 1) + JSON.stringify(clean).slice(1, -1);
        from = end;
      }
    }
    open = end + 1;
  }
  return out + line.slice(from);
}

function isDocument(text: string) {
  if (!/^\s*[[{]/.test(text)) return false;
  try { JSON.parse(text); return true; } catch { return false; }
}

// Indentation of a formatted document looks like source code, and escaped letters take six times the space.
// Join the lines and decode the letters without touching anything else.
function compact(text: string) {
  if (!isDocument(text)) return text;
  const lines = /[\r\n]/.test(text);
  let out = '';
  for (let at = 0; at < text.length;) {
    const string = text[at] === '"';
    const end = string ? stringEnd(text, at) + 1 : at + 1;
    if (string) out += text.slice(at, end).replace(/\\(?:u([\da-fA-F]{4})|.)/g, (escape, code: string | undefined) => {
      const letter = code ? String.fromCharCode(parseInt(code, 16)) : '';
      return letter > '\x7f' && /[\p{L}\p{N}\p{P}\p{S}]/u.test(letter) ? letter : escape;
    });
    else if (!lines || !/\s/.test(text[at]!)) out += text[at];
    at = end;
  }
  return out;
}

function excerpt(text: string, depth = 0): string {
  if (depth > nesting && text.includes('"')) throw deny();
  const plain = depth && !/^(?: {4}|\t)/.test(text) ? compact(text) : text;
  const whole = isDocument(plain);
  // Several parts or lines can each hold a document of their own.
  // Lines are judged as they came: replacing a string first could remove what marks a line as code.
  const clean = withoutCode(plain, line => withoutInline(cleanStrings(line, depth, whole || isDocument(line))));
  // withoutCode normalizes line endings. That alone is not a change.
  return clean === plain.replaceAll('\r\n', '\n') ? text : clean;
}

// Checks every decoded form of a text. A longer run of backslashes than nesting can produce hides nothing.
function checkLevels(text: string, check: (value: string) => void) {
  let current = text.replace(/\\{64,}/g, run => run.slice(0, 62 + run.length % 2));
  if (current !== text) check(text);
  for (let level = 0; ; level++) {
    check(current);
    const next = unescaped(current);
    if (next === current) return;
    if (level === 8) throw deny();
    current = next;
  }
}

function texts(item: unknown): string[] {
  if (!record(item)) return [];
  if (item.type === 'text' && typeof item.text === 'string') return [item.text];
  if (item.type === 'resource' && record(item.resource) && typeof item.resource.text === 'string') return [item.resource.text];
  return item.type === 'image' || item.type === 'audio' || item.type === 'resource' ? ['[' + item.type + ': «Поток» передаёт агенту только текст]'] : [];
}

/** The answer of a server as text the model may read. An error of the tool is an answer too: the model corrects its question. */
export function readResult(raw: Data, sensitive: (value: string) => boolean) {
  const content = Array.isArray(raw.content) ? raw.content.flatMap(texts) : [];
  const parts = content.some(Boolean) || !record(raw.structuredContent) ? content : [JSON.stringify(raw.structuredContent)];
  const check = (text: string) => {
    if (sensitive(text) || credentialLiteral(text) || text.includes('$' + '{secret:')) throw deny();
  };
  check(parts.join('\n'));
  // A fence may open in one part and close in another, so the parts are read together.
  const clean = excerpt(parts.map(part => compact(part.replace(/^\uFEFF/, ''))).join('\n')).replaceAll('\r\n', '\n');
  checkLevels(clean, check);
  return { ...(raw.isError === true && { failed: true }), untrustedText: clean.slice(0, 32000), truncated: clean.length > 32000 };
}
