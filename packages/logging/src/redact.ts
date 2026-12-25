import { randomUUID } from 'node:crypto';
import { authPattern, authValue, hasAuthValue, credentialQuery, decodeEscapes, privateKeyPattern, sensitiveKey, tokenPattern, userInfoPattern } from '@flow/shared';

const mask = '[скрыто]';
const privateKey = /cookie|screenshot|base64|^(?:frame|image|thumbnail|resumeUrl)$/i;
// Do not turn typed declarations in patches into credentials. Keep the colon
// exception narrow: a quoted value or an assignment is still sensitive.
const pair = /(["']?\b([\w-]{1,160})["']?[ \t]*(?:=|:(?![ \t]*(?:string|number|boolean|unknown|never|any)(?:\[\])?[ \t]*(?:[;,})]|\r?\n|$)))[ \t]*)(?=\S)/gi;
const auth = new RegExp(authPattern.source, 'gi');
// Only a colon may follow on the next line. An equals sign there underlines a heading.
const headers = /\b((?:proxy-)?authorization|(?:set-)?cookie)[^\S\r\n]{0,64}["']?[^\S\r\n]{0,64}(?:=|(?:\r?\n[^\S\r\n]{0,64})?:)\s*[^\r\n]+/i;
const global = (value: RegExp) => new RegExp(value.source, value.flags + 'g');

// A Russian heading can end in the English word "cookies". Only exempt
// an unquoted plural label followed by prose on the same line.
// Cookie and Set-Cookie headers, quoted fields and log masking stay strict.
function cookieGuidance(label: string, value: string) {
  // The matcher may include the opening quote of the JSON text value.
  // A property named "cookies" has a closing quote before the colon.
  if (!/^"?cookies[ \t]*:[ \t]+$/i.test(label) || !/^\p{Script=Cyrillic}{2,}[ \t]+\p{L}{2,}/u.test(value)) return false;
  // Markdown pipes and quotes can precede a cookie pair. Inspect the whole
  // line, including in an MCP JSON string wrapped in the gateway's JSON.
  const line = /^(?:[^\r\n\\]|\\"){1,512}(?=$|[\r\n]|\\{1,2}[rn])/.exec(value)?.[0];
  if (!line) return false;
  // SameSite is a policy flag. Any other assignment may carry a session.
  return !line.replace(/(^|\s)SameSite=(?:Strict|Lax|None)(?=[\s,.]|$)/gi, '').includes('=');
}

function assignment(line: string, strict: boolean) {
  for (const match of line.matchAll(pair)) {
    const key = match[2]!;
    if (!(sensitiveKey.test(key) || privateKey.test(key))) continue;
    const start = match.index! + match[1]!.length;
    if (strict && /^(?:null|undefined|true|false)(?:\s*[,;}]|\s*$)/.test(line.slice(start))) continue;
    if (strict && cookieGuidance(match[1]!, line.slice(start))) continue;
    return start;
  }
}

const privateUrl = (input: string) => credentialQuery(input) || /data:image\//i.test(input);
const literal = (input: string) => privateUrl(input) || privateKeyPattern.test(input) ||
  userInfoPattern.test(input) || tokenPattern.test(input) || headers.test(input);
function encoded(input: string) {
  if (!input.includes('%')) return false;
  const decoded = decodeEscapes(input);
  return decoded !== input && (literal(decoded) || hasAuthValue(decoded) ||
    decoded.split(/\r?\n/).some(line => assignment(line, true) !== undefined));
}

export function createRedactor() {
  const known = new Set<string>();
  const listeners = new Set<() => void>();
  let revision = 'rules-3';
  function protectedValue(input: string) {
    if (!input.includes('%') || !known.size) return false;
    try {
      const decoded = decodeURIComponent(input);
      return longestFirst.some(value => decoded.includes(value));
    } catch {
      const decoded = decodeEscapes(input);
      return longestFirst.some(value => decoded.includes(value));
    }
  }
  let longestFirst: string[] = [];

  // Decisions at input boundaries use explicit evidence of a credential,
  // independently of conservative log masking and log-specific length limits.
  function containsSecret(input: string) {
    if (protectedValue(input) || longestFirst.some(value => input.includes(value)) || literal(input) || encoded(input)) return true;
    if (hasAuthValue(input)) return true;
    return input.split(/\r?\n/).some(line => assignment(line, true) !== undefined);
  }

  function text(input: string, maxLength = 4096) {
    if (input.length > maxLength || /iVBORw0KGgo|\/9j\/4AAQSkZJRg/.test(input) || privateUrl(input) || encoded(input)) return mask;
    let result = input;
    for (const value of longestFirst) result = result.replaceAll(value, mask);
    if (protectedValue(result)) return mask;
    const scrubbed = result
      .replace(global(privateKeyPattern), mask)
      .replace(global(headers), '$1: ' + mask)
      .replace(auth, (match, scheme, token) => authValue(scheme, token) ? scheme + ' ' + mask : match)
      .replace(global(userInfoPattern), '$1' + mask + '@')
      .replace(global(tokenPattern), mask);
    return scrubbed.replace(/[^\r\n]+/g, line => {
      const start = assignment(line, false);
      return start === undefined ? line : line.slice(0, start) + mask;
    });
  }

  function clean(value: unknown, depth = 0): unknown {
    if (depth > 8) return mask;
    if (typeof value === 'string') return text(value);
    if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
    if (Array.isArray(value)) return value.slice(0, 64).map(item => clean(item, depth + 1));
    if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
      return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined).slice(0, 64)
        .map(([name, field]) => [text(name), sensitiveKey.test(name) || privateKey.test(name) ? mask : clean(field, depth + 1)]));
    }
    return mask;
  }

  return {
    text, clean, containsSecret, revision: () => revision,
    onChange(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    protect(value: string) {
      if (!value || known.has(value)) return;
      known.add(value);
      known.add(JSON.stringify(value).slice(1, -1));
      try { known.add(encodeURIComponent(value)); } catch { /* Not a valid URL component. */ }
      longestFirst = [...known].sort((a, b) => b.length - a.length);
      // This stamp enters SQLite. It must neither encode a secret nor collide across vaults.
      revision = randomUUID();
      for (const listener of listeners) listener();
    },
  };
}
export type Redactor = ReturnType<typeof createRedactor>;
