import { z } from 'zod';
import { executionMode } from './execution.ts';

export const gitlabProjectPath = z.string().max(255).regex(/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/)
  .refine(path => !path.split('/').some(part => part === '.' || part === '..'));
// Syntax only. The selected adapter must authorize the repository, branch,
// destination and returned provider URL before accepting a receipt.
const path = z.string().max(180).regex(/^[a-zA-Z0-9_][a-zA-Z0-9._-]*(?:\/[a-zA-Z0-9_][a-zA-Z0-9._-]*)*$/)
  .refine(value => !value.includes('..') && !value.split('/').some(part => part.endsWith('.lock') || part.endsWith('.')));
export const deliveryTarget = z.strictObject({
  repository: gitlabProjectPath, branch: path, base: path,
  /** The channel of the reply draft; a delivery to a company GitLab of an older «Поток» has none. */
  channel: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/).optional(),
});
export const gitRevision = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const mergeRequest = z.strictObject({
  iid: z.int().positive(),
  title: z.string().min(1).max(250),
  // A company host may have no dot in its name, which z.httpUrl refuses.
  url: z.string().max(600).refine(raw => {
    if (!URL.canParse(raw)) return false;
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.username && !url.password && !/[?#@\\\s]/.test(raw);
  }),
});
const result = z.strictObject({
  mode: executionMode, target: deliveryTarget, commit: gitRevision,
});
export const preparedDraft = result.extend({
  stage: z.literal('draft'), mr: mergeRequest, text: z.string().min(1).max(2602),
});
export const delivery = z.discriminatedUnion('stage', [
  result.extend({ stage: z.literal('push') }),
  result.extend({ stage: z.literal('mr'), mr: mergeRequest }),
  preparedDraft,
]);
export type Delivery = z.infer<typeof delivery>;
export type DeliveryTarget = z.infer<typeof deliveryTarget>;
export type MergeRequest = z.infer<typeof mergeRequest>;

export const pushReceipt = z.strictObject({ ref: z.string(), after: gitRevision, project: path });
export const gitlabResponse = z.strictObject({
  iid: z.int().positive(), state: z.literal('opened'),
  source_branch: path, target_branch: path, sha: gitRevision,
  title: mergeRequest.shape.title, web_url: mergeRequest.shape.url,
});

// The first line of a test report in a run of an older «Поток» on a company repository; the lines after it are the output of a failure.
const testVerdict = { failed: 'не пройдены', unfinished: 'не завершились', missing: 'Команда тестов не задана' };
/** What the approval card says about the tests: a failure must never look like a pass. */
export function testOutcome([first = '']: readonly string[]): 'passed' | 'failed' | 'missing' {
  if (!first || first === testVerdict.missing) return 'missing';
  return first.includes(' · ' + testVerdict.failed) || first.endsWith(' · ' + testVerdict.unfinished) ? 'failed' : 'passed';
}
/** The files a git diff changes, as its headers name them. */
export function changedFiles(diff: string) {
  const files: string[] = [];
  for (const block of diff.split(/^diff --git /m).slice(1)) {
    const head = block.split(/^@@ /m)[0]!;
    const [, added] = /^\+\+\+ "?b\/(.*?)"?\t?$/m.exec(head) ?? [], [, removed] = /^--- "?a\/(.*?)"?\t?$/m.exec(head) ?? [];
    files.push(added ?? removed ?? /^(?:"?a\/.*?"?) "?b\/(.*?)"?$/m.exec(head)?.[1] ?? 'файл');
  }
  return files;
}
/** Changed files whose content a diff cannot show. */
export function binaryFiles(diff: string) {
  return diff.split(/^(?=diff --git )/m).filter(block => /^(?:GIT binary patch|Binary files )/m.test(block.split(/^@@ /m)[0]!)).flatMap(changedFiles);
}
// An emoji is one of the standard sequences: whatever invisible comes after it is not a part of it.
const unseen = new RegExp('(\\p{RGI_Emoji})|[\\p{Default_Ignorable_Code_Point}\\u202a-\\u202e\\u2060-\\u2069]', 'gv');
/** S6-15, S8-06: characters that reorder or hide text would let code look different from what it does. */
export function visible(line: string) {
  return line.replace(unseen, (char, emoji?: string) => emoji ?? '⟨U+' + char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0') + '⟩');
}
