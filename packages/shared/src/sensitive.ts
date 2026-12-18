// Shared lexical checks only. The main process also knows the values in its vault.
export const sensitiveKey = /password|passwd|(?:^|[-_])pwd(?:$|[-_])|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|authorization|credential|signature|code[-_]?verifier|dsn|(?:database|pg|redis|mongo(?:db)?)[-_]?url|(?:^|[-_])uri(?:$|[-_])|x[-_]flow[-_]node/i;
export const tokenPattern = /\b(?:sk-(?:proj-|svcacct-)?|gh[pousr]_|github_pat_|glpat-|xox[baprs]-)[\w-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/;
export const userInfoPattern = /(\b[\w+.-]{1,64}:\/\/)[^/?#\s<>"]+@/;
export const privateKeyPattern = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/;

export function decodeEscapes(input: string) {
  // Decode ASCII delimiters independently, including when another escape is malformed.
  return input.replace(/%([a-f0-9]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

export function credentialQuery(input: string) {
  return /\/auth\/callback(?:[?#]|$)|[?&#](?:code|state|access[-_]?token|refresh[-_]?token|id[-_]?token|code[-_]?verifier|signature|api[-_]?key|access[-_]?key|x-flow-node)=/i.test(input);
}

export function credentialLiteral(input: string) {
  const unsafe = (value: string) => tokenPattern.test(value) || userInfoPattern.test(value) ||
    privateKeyPattern.test(value) || credentialQuery(value) || /\b(?:Bearer|Basic)\s+[A-Za-z0-9+/_=-]{8,}/i.test(value);
  return unsafe(input) || (input.includes('%') && unsafe(decodeEscapes(input)));
}
