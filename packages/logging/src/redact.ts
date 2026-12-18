const mask = '[скрыто]';
const privateKey = /authorization|code[-_]?verifier|cookie|password|passwd|token|credential|secret|api[-_]?key|private[-_]?key|screenshot|base64/i;
const pairs = /(["']?\b[\w-]*(?:token|code[-_]?verifier|password|passwd|secret|api[-_]?key|credential|signature)["']?\s*[=:]\s*)[^\r\n]*/gi;
const headers = /\b((?:proxy-)?authorization|(?:set-)?cookie)\s*["']?\s*[:=]\s*[^\r\n]+/gi;
const auth = /\b(bearer|basic)\s+[\w.+/=~-]+/gi;
const tokens = /\b(?:sk-(?:proj-|svcacct-)?|gh[pousr]_|github_pat_|glpat-|xox[baprs]-)[\w-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/g;
const pem = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;

export function createRedactor() {
  const known = new Set<string>();
  let longestFirst: string[] = [];

  function text(input: string, maxLength = 4096) {
    if (input.length > maxLength || /data:image\/|(?:\/|%2f)auth(?:\/|%2f)callback(?:[?#]|%3f|$)|[?&](?:code|code_verifier|state|access_token)=/i.test(input)) return mask;
    let result = input;
    for (const value of longestFirst) result = result.replaceAll(value, mask);
    return result
      .replace(pem, mask)
      .replace(headers, '$1: ' + mask)
      .replace(auth, '$1 ' + mask)
      .replace(pairs, '$1' + mask)
      .replace(/(\b[\w+.-]{1,64}:\/\/)[^/\s@]+@/g, '$1' + mask + '@')
      .replace(tokens, mask);
  }

  function clean(value: unknown, depth = 0): unknown {
    if (depth > 8) return mask;
    if (typeof value === 'string') return text(value);
    if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
    if (Array.isArray(value)) return value.slice(0, 64).map(item => clean(item, depth + 1));
    if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
      return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined).slice(0, 64).map(([name, field]) =>
        [text(name), privateKey.test(name) ? mask : clean(field, depth + 1)]));
    }
    return mask;
  }

  return {
    text,
    clean,
    protect(value: string) {
      if (!value) return;
      known.add(value);
      try { known.add(encodeURIComponent(value)); } catch { /* Not a valid URL component. */ }
      longestFirst = [...known].sort((a, b) => b.length - a.length);
    },
  };
}
export type Redactor = ReturnType<typeof createRedactor>;
