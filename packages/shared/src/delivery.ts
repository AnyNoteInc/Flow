import { z } from 'zod';
import { executionMode } from './execution.ts';
import { gitlabProjectPath } from './services.ts';

// Syntax only. The selected adapter must authorize the repository, branch,
// destination and returned provider URL before accepting a receipt.
const path = z.string().max(180).regex(/^[a-zA-Z0-9_][a-zA-Z0-9._-]*(?:\/[a-zA-Z0-9_][a-zA-Z0-9._-]*)*$/)
  .refine(value => !value.includes('..') && !value.split('/').some(part => part.endsWith('.lock') || part.endsWith('.')));
export const deliveryTarget = z.strictObject({
  repository: gitlabProjectPath, branch: path, base: path,
  /** The channel of the reply draft; outside the test profile the draft has none until S6-17.5. */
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

// S6-08, S6-17.4: what the approved delivery writes to the company GitLab.
/** Branch names Flow writes: below flow/, nothing git or GitLab would read specially. */
export const deliveryBranch = z.string().max(200).regex(/^flow\/[A-Za-z0-9][A-Za-z0-9._-]{0,150}$/)
  .refine(name => !name.endsWith('.lock') && !name.includes('..'));
/** One delivery: the run and the approved digest. */
export const deliveryKey = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:_-]{0,159}$/);
const file = z.string().min(1).max(1024);
const content = z.string().max(8 * 1024 * 1024);
export const fileAction = z.discriminatedUnion('action', [
  z.strictObject({ action: z.enum(['create', 'update']), file_path: file, content, encoding: z.literal('base64') }),
  z.strictObject({ action: z.literal('delete'), file_path: file }),
  z.strictObject({ action: z.literal('chmod'), file_path: file, execute_filemode: z.boolean() }),
]).refine(({ file_path: name }) => !name.startsWith('/') && !name.split('/').some(part => part === '..' || part.toLowerCase() === '.git'), 'Unsafe file path');
export const fileActions = z.array(fileAction).min(1).max(500);
export type FileAction = z.infer<typeof fileAction>;

const words = (max: number) => z.string().trim().min(1).max(max);
/** The approved files as one commit on a new branch from exactly `start`. */
export const companyCommit = z.strictObject({
  project: gitlabProjectPath, branch: deliveryBranch, start: gitRevision, key: deliveryKey, message: words(2000), actions: fileActions,
});
export const companyMergeRequest = z.strictObject({
  project: gitlabProjectPath, branch: deliveryBranch, base: path, sha: gitRevision, title: mergeRequest.shape.title, description: words(20_000),
});
export type CompanyCommit = z.infer<typeof companyCommit>;
export type CompanyMergeRequest = z.infer<typeof companyMergeRequest>;

/**
 * Words of an agent or of an event for a commit, a merge request title or its description, on one line.
 * GitLab acts on some text: «/merge» at the start of a line, «Closes #12» or «Closes PAY-12», «@all»,
 * links and HTML. Here they become plain words, so a report cannot merge, close or notify anything.
 */
export function inertText(text: string, max: number) {
  return text.normalize('NFC').replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').replace(/[<>`[\]\\]/g, ' ').replace(/([#!$%&~@^])(?=[\p{L}\p{N}_"])/gu, '$1 ')
    .replace(/([A-Z][A-Z0-9_]+)-(?=[0-9])/g, '$1\u2011').replace(/:\/\//g, ': //').replace(/ {2,}/g, ' ').trim().replace(/^\/+/, '').trim().slice(0, max).trim();
}

// The first line of a test report in a run outside the test profile; the lines after it are the output of a failure.
export const testVerdict = { failed: 'не пройдены', unfinished: 'не завершились', missing: 'Команда тестов не задана' };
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
