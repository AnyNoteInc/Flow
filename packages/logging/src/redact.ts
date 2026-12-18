import { credentialQuery, decodeEscapes, privateKeyPattern, sensitiveKey, tokenPattern, userInfoPattern } from '@flow/shared';

const mask = '[скрыто]';
const privateKey = /cookie|screenshot|base64/i;
// Do not turn typed declarations in patches into credentials. Keep the colon
// exception narrow: a quoted value or an assignment is still sensitive.
const pair = /(["']?\b([\w-]{1,160})["']?[ \t]*(?:=|:(?![ \t]*(?:string|number|boolean|unknown|never|any)(?:\[\])?[ \t]*(?:[;,})]|\r?\n|$)))[ \t]*)(?=\S)/gi;
const auth = /\b(bearer|basic)[ \t]+([^\s"'<>]+)/gi;
const headers = /\b((?:proxy-)?authorization|(?:set-)?cookie)\s*["']?\s*[:=]\s*[^\r\n]+/i;
const global = (value: RegExp) => new RegExp(value.source, value.flags + 'g');

function authValue(scheme: string, token: string) {
  if (scheme.toLowerCase() === 'bearer') return /[^.,;:!?]/.test(token);
  // Basic credentials encode "user:password". Ordinary text like "basic test"
  // must remain usable in comments and in the names of automated tests.
  if (!/^[a-z\d+/]+={0,2}$/i.test(token)) return false;
  try { return atob(token).includes(':'); } catch { return false; }
}

function assignment(line: string, strict: boolean) {
  for (const match of line.matchAll(pair)) {
    const key = match[2]!;
    if (!(sensitiveKey.test(key) || privateKey.test(key))) continue;
    const start = match.index! + match[1]!.length;
    if (strict && /^(?:null|undefined|true|false)(?:\s*[,;}]|\s*$)/.test(line.slice(start))) continue;
    return start;
  }
}

const privateUrl = (input: string) => credentialQuery(input) || /data:image\//i.test(input);
const literal = (input: string) => privateUrl(input) || privateKeyPattern.test(input) ||
  userInfoPattern.test(input) || tokenPattern.test(input) || headers.test(input);
const encoded = (input: string) => input.includes('%') && literal(decodeEscapes(input));

export function createRedactor() {
  const known = new Set<string>();
  let longestFirst: string[] = [];

  // Decisions at input boundaries use explicit evidence of a credential,
  // independently of conservative log masking and log-specific length limits.
  function containsSecret(input: string) {
    if (longestFirst.some(value => input.includes(value)) || literal(input) || encoded(input)) return true;
    for (const [, scheme, token] of input.matchAll(auth)) {
      if (authValue(scheme!, token!)) return true;
    }
    return input.split(/\r?\n/).some(line => assignment(line, true) !== undefined);
  }

  function text(input: string, maxLength = 4096) {
    if (input.length > maxLength || privateUrl(input) || encoded(input)) return mask;
    let result = input;
    for (const value of longestFirst) result = result.replaceAll(value, mask);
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
    text, clean, containsSecret,
    protect(value: string) {
      if (!value) return;
      known.add(value);
      known.add(JSON.stringify(value).slice(1, -1));
      try { known.add(encodeURIComponent(value)); } catch { /* Not a valid URL component. */ }
      longestFirst = [...known].sort((a, b) => b.length - a.length);
    },
  };
}
export type Redactor = ReturnType<typeof createRedactor>;
