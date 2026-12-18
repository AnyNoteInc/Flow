// Shared lexical checks only. The main process also knows the values in its vault.
export const sensitiveKey = /password|passwd|(?:^|[-_])pwd(?:$|[-_])|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|authorization|credential|signature|code[-_]?verifier|dsn|(?:database|pg|redis|mongo(?:db)?)[-_]?url|(?:^|[-_])uri(?:$|[-_])|cookie|x[-_]flow[-_](?:node|engine|proof|lease|session|ticket)/i;
export const tokenPattern = /\b(?:sk-(?:proj-|svcacct-)?|gh[pousr]_|github_pat_|glpat-|xox[baprs]-)[\w-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/;
export const userInfoPattern = /(\b[\w+.-]{1,64}:\/\/)[^/?#\s<>"]+@/;
export const privateKeyPattern = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/;

export function decodeEscapes(input: string) {
  // Decode ASCII delimiters independently, including when another escape is malformed.
  return input.replace(/%([a-f0-9]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

export function credentialQuery(input: string) {
  if (/\/auth\/callback(?:[?#]|$)/i.test(input)) return true;
  for (const [, key] of input.matchAll(/[?&#]([\w.-]{1,160})=/g)) {
    if (sensitiveKey.test(key!) || /^(?:code|state|key|auth)$/i.test(key!)) return true;
  }
  return false;
}

export const authPattern = /\b(bearer|basic)[ \t]+([^\s"'<>]+)/i;
export function authValue(scheme: string, token: string) {
  if (scheme.toLowerCase() === 'bearer') return /[^.,;:!?]/.test(token);
  const payload = /^[a-z0-9+/]+={0,2}/i.exec(token)?.[0];
  if (!payload) return false;
  try { return atob(payload).includes(':'); } catch { return false; }
}

export function hasAuthValue(input: string) {
  for (const [, scheme, token] of input.matchAll(new RegExp(authPattern.source, 'gi'))) {
    if (authValue(scheme!, token!)) return true;
  }
  return false;
}

export function credentialLiteral(input: string) {
  const unsafe = (value: string) => tokenPattern.test(value) || userInfoPattern.test(value) ||
    privateKeyPattern.test(value) || credentialQuery(value) || hasAuthValue(value);
  return unsafe(input) || (input.includes('%') && unsafe(decodeEscapes(input)));
}
