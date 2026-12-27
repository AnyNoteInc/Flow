import { boundProfile } from './profiles.ts';
import { memoryPacket, memoryText } from './memory.js';
import { workspaceLocation } from './access.js';
import { codexModels, rolePreset } from './preferences.js';
import { observationCheck } from './observation-records.ts';
import { watchCheck, watchVerdict } from './watches.js';
import { repositorySlot } from './repositories.ts';
import { threadScope } from './codex-scope.ts';
import { processMemoryAccount } from './codex-profiles.ts';
import { chatStep, contextUsage, questionAnswer, sessionModel } from './conversations.js';
import { toolLease } from './tools.js';
import { terminalSize } from './terminal.js';
import { digest, workflowLinks, workflowTestTarget, plainInstruction, referenceName, stepInstruction } from './workflows.js';
import { computerAppId, computerAsk, desktopBundle } from './computer.js';
import { credentialLiteral, decodeEscapes } from './sensitive.js';
import { withoutCode } from './codex-scope.js';
import { z } from 'zod';

// Private messages over Electron's utilityProcess port. Never exposed by preload.
const id = z.string().min(1).max(256);
const method = z.enum(['chatgpt', 'apiKey']);
export const threadMemory = z.strictObject({
  enabled: z.boolean(),
  disableOnExternalContext: z.boolean(),
  minimumRemaining: z.int().min(0).max(100),
});
export type ThreadMemory = z.infer<typeof threadMemory>;


export const graphAgentTask = z.strictObject({
  binding: boundProfile.optional(),
  scope: threadScope.optional(),
  /** Codex memory of process runs, in its own CODEX_HOME (S6-14). Only a live run of a process with memory on sets it. */
  memory: z.literal(true).optional(),
  context: memoryPacket.optional(),
  /** A live triage of a message answers with the fields of `commAnalysis`, as JSON in the report (S6-17.5). */
  output: z.literal('triage').optional(),
  /** An agent that is given letters (S8-11): the turn starts only in a thread without any tool, outside every repository and without memory. */
  closed: z.literal(true).optional(),
  threadId: z.uuid(), model: referenceName, prompt: stepInstruction,
  effort: rolePreset.shape.effort.optional(), instruction: rolePreset.shape.instruction.optional(),
  // Outside the test profile the input carries the run's events as data: longer than an instruction, links included.
  role: z.enum(['analyst', 'developer', 'reviewer']), input: z.string().min(1).max(64_000).refine(value => !credentialLiteral(value)),
});
export type GraphAgentTask = z.infer<typeof graphAgentTask>;
export const graphAgentAnswer = z.strictObject({ threadId: z.uuid(), model: referenceName, report: plainInstruction });
export type GraphAgentAnswer = z.infer<typeof graphAgentAnswer>;
export const reviewEvidence = z.strictObject({
  author: z.uuid(), diff: z.string().min(1).max(32768), tests: z.array(z.string().min(1).max(240)).min(1).max(12),
});
export type ReviewEvidence = z.infer<typeof reviewEvidence>;
export function reviewPayload(run: string, round: number, value: ReviewEvidence) {
  const { author, diff, tests } = reviewEvidence.parse(value);
  return JSON.stringify([run, round, author, diff, tests]);
}
export const proposedFile = z.strictObject({
  path: z.string().regex(/^[a-z0-9_-]+\.[a-z0-9]+$/i).max(100), content: z.string().min(1).max(32768),
});
export type ProposedFile = z.infer<typeof proposedFile>;
export const workflowTask = z.strictObject({
  evidence: reviewEvidence.optional(),
  scope: threadScope.optional(),
  binding: boundProfile.optional(),
  context: memoryPacket.optional(),
  runId: z.uuid(), threadId: z.uuid(), role: z.enum(['developer', 'reviewer']),
  round: z.int().min(1).max(3), workspace: workspaceLocation.optional(),
  comment: z.string().max(1000).optional(),
  // S6-17.3d2: outside the test profile the error the run was started for, and the role's model.
  issue: z.strictObject({ shortId: z.string().regex(/^[A-Z0-9]{1,20}-[A-Z0-9]{1,12}$/), title: z.string().min(1).max(320),
    link: z.string().max(295), level: z.enum(['debug', 'info', 'warning', 'error', 'fatal']).optional() }).optional(),
  model: referenceName.optional(), effort: rolePreset.shape.effort.optional(),
  /** S7-10: the person's folders of repositories, closed in the thread's file rules. */
  closed: z.array(z.string().min(2).max(4096).regex(/^\//)).max(20).optional(),
}).refine(task => (task.role === 'reviewer') === !!task.evidence);
export type WorkflowTask = z.infer<typeof workflowTask>;
export const workflowAnswer = z.strictObject({
  threadId: z.uuid(), model: referenceName,
  patch: proposedFile.optional(), reviewed: digest.optional(),
  report: z.string().min(1).max(500),
  outcome: z.enum(['fix', 'accept', 'return', 'reject']),
// A recorded developer proposes one file; a live one edits the worktree itself and sends no patch (S6-17.3d2).
}).refine(answer => answer.outcome === 'fix' ? !answer.reviewed : !answer.patch && !!answer.reviewed);
export type WorkflowAnswer = z.infer<typeof workflowAnswer>;
export const screenAction = z.strictObject({
  index: z.int().min(0).max(2), scene: z.enum(['cart', 'processing', 'receipt']),
  text: z.string().min(1).max(180), next: z.string().min(1).max(180).nullable(),
});
export type ScreenAction = z.infer<typeof screenAction>;
const screenKey = { runId: z.uuid(), threadId: z.uuid() };
/**
 * S6-17.3d3, S7-13: a live interface check. Codex reproduces the error with the tools of the built-in browser in a tab
 * with a profile of its own, which the core opened on the repository's local address after the person approved it.
 * The thread has no computer use.
 */
export const interfaceCheckTask = z.strictObject({
  runId: z.uuid(), threadId: z.uuid(), model: referenceName,
  address: z.string().max(200).regex(/^http:\/\/(?:localhost|127\.0\.0\.1):[1-9][0-9]{0,4}(?:\/[A-Za-z0-9._~/-]*)?$/),
  issue: z.strictObject({ shortId: z.string().regex(/^[A-Z0-9]{1,20}-[A-Z0-9]{1,12}$/), title: z.string().min(1).max(320) }),
});
export type InterfaceCheckTask = z.infer<typeof interfaceCheckTask>;
export const interfaceCheckAnswer = z.strictObject({ threadId: z.uuid(), passed: z.boolean(), report: z.string().min(1).max(240) });
export type InterfaceCheckAnswer = z.infer<typeof interfaceCheckAnswer>;

// Mail-specific filters also run before sending a preview to the model. Discard the whole
// row for authentication mail, even when the passcode is on a different part of the row.
const mailCredential = /парол|одноразов|ваш\s+код|подтверждени[ея]\s+(?:входа|доступа)|код(?:ы)?\s+(?:(?:для|на|из)\s+)?(?:вход|доступ|авторизац|верификац|подтвержден|безопасност|проверк|аутентификац|восстановлен|смс)|\b(?:otp|pin|2fa|mfa|totp|password|passcode|passphrase|one[- ]time|verification code|authentication code|security code|login code|sign[- ]in|your code|code is)\b/i;
function authenticationMail(text: string) {
  if (mailCredential.test(text) || /(?:код|пин|code)\s*[:=—-]\s*[a-z\d]{4,}/i.test(text)) return true;
  return /(?:код|пин|подтверд|войдите|не\s+(?:сообщайте|передавайте|называйте)|никому|\bcode\b|verify|confirm|log[- ]?in|never share|do not share)/i.test(text) &&
    /\d(?:[ -]?\d){3,}/.test(text);
}
export const computerMailField = memoryText.refine(value => {
  const text = decodeEscapes(value).normalize('NFKC');
  return memoryText.safeParse(text).success && plainInstruction.safeParse(text).success && withoutCode(text) === text &&
    !authenticationMail(text) && !/^\d{4,8}$|`|\b(?:www\.|mailto:|file:|data:|javascript:)|\]\(/i.test(text);
});
const mailItem = z.strictObject({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2} (?:[01]\d|2[0-3]):[0-5]\d$/)
    .refine(value => z.iso.date().safeParse(value.slice(0, 10)).success),
  sender: computerMailField.max(120), subject: computerMailField.max(200), summary: computerMailField.max(550),
});
export const computerMailReport = z.strictObject({ items: z.array(mailItem).max(50), complete: z.boolean() });
export const computerMailAnswer = computerMailReport.extend({ threadId: z.uuid() });
export type ComputerMailAnswer = z.infer<typeof computerMailAnswer>;
function safePreview({ sender = '', subject, preview }: { sender?: string; subject: string; preview: string }) {
  return !authenticationMail(decodeEscapes([sender, subject, preview].join(' ')).normalize('NFKC'));
}
export const exchangePreview = mailItem.omit({ summary: true }).extend({ preview: computerMailField.max(550) }).refine(safePreview);
export type ExchangePreview = z.infer<typeof exchangePreview>;
// Strip recipients, attachment metadata and every other field at the connector boundary.
export const readExchangeMessage = z.object({
  id: z.string().min(1).max(2048), unread: z.literal(false), received: z.iso.datetime({ offset: true }),
  from: z.string().max(120), subject: z.string().max(200), untrusted_preview: z.string().max(2048),
}).refine(row => !credentialLiteral(row.untrusted_preview) &&
  safePreview({ sender: row.from, subject: row.subject, preview: row.untrusted_preview }));
// Only the core selects the interval and reads Exchange. A batch replaces the UI
// lookup and grants no tools. The private utility port is not exposed via preload.
export const computerMailTask = z.strictObject({
  ...screenKey, model: referenceName, since: z.iso.datetime(), until: z.iso.datetime(),
  exchange: z.array(exchangePreview).min(1).max(50).optional(),
}).refine(({ since, until }) => Date.parse(since) < Date.parse(until));
export type ComputerMailTask = z.infer<typeof computerMailTask>;
// One private check with the main process's active redactor, just before turn/start.
// The response is a one-use decision, never the secret value or the preview.
export const computerMailInput = z.array(z.strictObject({
  id: z.string().max(2), subject: mailItem.shape.subject, preview: computerMailField,
}).refine(safePreview)).min(1).max(50).refine(rows => rows.every((row, i) => row.id === String(i + 1)));
const mailCheck = { id, ...screenKey, session: z.uuid(), nonce: z.uuid() };

/** S8-07: the person's chat with every tool they allowed, or the helper of one process. */
export const chatPurpose = z.enum(['personal', 'assistant']);
/**
 * S7-06: a terminal of the person, started by a separate app-server with the user's rights. The core picks the folder,
 * the shell and its environment; the host only passes them on. Its output goes back to the core, not to a thread.
 */
const terminal = z.uuid();
const terminalBytes = z.base64().max(131_072);
export const terminalStart = z.strictObject({
  cwd: z.string().min(2).max(4096).startsWith('/').or(z.string().regex(/^[A-Za-z]:\\/).max(4096)),
  command: z.array(z.string().min(1).max(4096)).min(1).max(4),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/), z.string().max(32_768))
    .refine(env => Object.keys(env).length <= 48),
  size: terminalSize,
});
export type TerminalStart = z.infer<typeof terminalStart>;
export const hostRequest = z.discriminatedUnion('method', [
  z.strictObject({ id, method: z.literal('status') }),
  z.strictObject({ id, method: z.literal('interfaceCheck'), task: interfaceCheckTask,
    tools: z.literal(true).optional(), session: z.uuid().optional() }),
  /** `computer` is the application whose Computer Use reads Apple Mail; a task with previews needs none (S8-08). */
  z.strictObject({ id, method: z.literal('computerMail'), session: z.uuid(), task: computerMailTask, computer: desktopBundle.optional() }),
  z.strictObject({ method: z.literal('mailChecked'), ...mailCheck, allowed: z.boolean() }),
  /** S8-10: how the window of one app looks now, for an observation. No model turn. */
  z.strictObject({ id, method: z.literal('computerView'), session: z.uuid(), threadId: z.uuid(), app: computerAppId, computer: desktopBundle }),
  z.strictObject({ id, method: z.literal('graphAgent'), task: graphAgentTask,
    tools: z.literal(true).optional(), session: z.uuid().optional() }),
  z.strictObject({ id, method: z.literal('workflow'), task: workflowTask }),
  z.strictObject({ id, method: z.literal('screenPlay'), ...screenKey, workspace: workspaceLocation.optional(),
    scope: threadScope.optional(),
    resume: z.strictObject({ index: screenAction.shape.index, changed: z.boolean() }).optional() }),
  z.strictObject({ id, method: z.literal('screenInterrupt'), ...screenKey }),
  z.strictObject({ id, method: z.literal('screenEnd'), ...screenKey }),
  /** S8-08: does the runtime of this verified application start under Flow's settings. No model turn, no app is touched. */
  z.strictObject({ id, method: z.literal('computerStatus'), computer: desktopBundle }),
  /** The core's one answer to `askComputer`. */
  z.strictObject({ id, method: z.literal('computerDecided'), nonce: z.uuid(), allowed: z.boolean() }),
  z.strictObject({ id, method: z.literal('login'), auth: method, apiKey: z.string().min(1).optional() }),
  z.strictObject({ id, method: z.literal('logout'), pendingOnly: z.literal(true).optional() }),
  z.strictObject({ id, method: z.literal('grantTools'), threadId: z.uuid(), lease: toolLease.optional() }),
  z.strictObject({ id, method: z.literal('watchCheck'), threadId: z.uuid(), session: z.uuid(), input: watchCheck.or(observationCheck) }),
  z.strictObject({ id, method: z.literal('question'), slot: repositorySlot.optional(), threadId: z.uuid(), session: z.uuid(), text: plainInstruction }),
  z.strictObject({ id, method: z.literal('send'), focus: workflowTestTarget.optional(), tools: z.literal(true).optional(),
    // S6-17.3e4: what a live chat with tools is for, and the names it may use there: connections, projects, repositories.
    purpose: chatPurpose.optional(), facts: z.string().max(16_000).optional(), session: z.uuid(), threadId: id,
    /** What the person wrote, after the decisions made meanwhile, which are never cut. */
    text: z.string().min(1).max(96_000), memory: threadMemory.optional(),
    // S7-03: the Codex thread a reopened session continues, and its last messages if that thread is gone.
    resume: id.optional(), history: z.string().max(16_000).optional(),
    // S8-08: the verified application whose Computer Use this chat may use. Without it the chat has none.
    computer: desktopBundle.optional(),
    // S7-04: the choice of the session. Codex would keep an earlier one, so it goes with every message.
    choice: sessionModel.optional(),
    // S7-11: a session in a branch of the person's own repository whose code may reach Codex: the branch's working
    // copy in Flow's folder, its clone, and the person's folders of repositories that stay closed.
    code: z.strictObject({ branch: z.uuid(), repository: z.uuid(), workspace: workspaceLocation, name: z.string().min(1).max(255),
      closed: z.array(z.string().min(2).max(4096).regex(/^\//)).max(20) }).optional() }),
  /** Deletes one Codex thread of a removed session (S7-03). */
  z.strictObject({ id, method: z.literal('forget'), thread: id }),
  /** `thread` is the Codex thread of a reopened session that the host has not loaded yet (S7-03). */
  z.strictObject({ id, method: z.literal('memory'), threadId: id, enabled: z.boolean(), thread: id.optional() }),
  z.strictObject({ id, method: z.literal('memoryReset') }),
  // The second CODEX_HOME (state/codex-runs) holds process memory and its own sign-in (S6-14).
  z.strictObject({ id, method: z.literal('runsStatus') }),
  z.strictObject({ id, method: z.literal('runsLogin') }),
  z.strictObject({ id, method: z.literal('runsLogout') }),
  z.strictObject({ id, method: z.literal('runsReset') }),
  /** The models of the signed-in account, for the role presets outside the test profile. */
  z.strictObject({ id, method: z.literal('models') }),
  z.strictObject({ id, method: z.literal('personalNotes'), session: z.uuid() }),
  z.strictObject({ id, method: z.literal('newThread'), threadId: id }),
  z.strictObject({ id, method: z.literal('cancel'), threadId: id }),
  z.strictObject({ id, method: z.literal('terminalOpen'), terminal, start: terminalStart }),
  z.strictObject({ id, method: z.literal('terminalWrite'), terminal, data: terminalBytes }),
  z.strictObject({ id, method: z.literal('terminalResize'), terminal, size: terminalSize }),
  z.strictObject({ id, method: z.literal('terminalClose'), terminal }),
  z.strictObject({ id, method: z.literal('shutdown') }),
]);

export type ChatPurpose = z.infer<typeof chatPurpose>;

export const hostMessage = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('checkMail'), ...mailCheck, owner: digest, rows: computerMailInput }),
  z.strictObject({ type: z.literal('bindTools'), id, threadId: z.uuid(), session: z.uuid(), verified: z.literal(true).optional() }),
  z.strictObject({ type: z.literal('revokeTools'), session: z.uuid(), threadId: z.uuid().optional() }),
  z.strictObject({ type: z.literal('account'), id: id.optional(), session: z.uuid(), method: method.nullable(), pending: z.boolean(),
    loginError: z.enum(['credentials', 'failed']).optional(), reset: z.boolean().optional(), owner: z.string().regex(/^[a-f0-9]{64}$/).optional() }),
  z.strictObject({ type: z.literal('loginUrl'), id, url: z.url({ protocol: /^https$/ }) }),
  z.strictObject({ type: z.literal('runsAccount'), id, state: processMemoryAccount }),
  z.strictObject({ type: z.literal('graphAgent'), id, answer: graphAgentAnswer }),
  z.strictObject({ type: z.literal('interfaceCheck'), id, answer: interfaceCheckAnswer }),
  z.strictObject({ type: z.literal('computerMail'), id, answer: computerMailAnswer }),
  z.strictObject({ type: z.literal('computerView'), id, text: z.string().max(200_000) }),
  z.strictObject({ type: z.literal('workflow'), id, answer: workflowAnswer }),
  z.strictObject({ type: z.literal('screenAction'), ...screenKey, action: screenAction }),
  z.strictObject({ type: z.literal('screenResumed'), id, ...screenKey }),
  z.strictObject({ type: z.literal('screenResult'), id, ...screenKey, result: z.enum(['done', 'interrupted']) }),
  z.strictObject({ type: z.literal('watchVerdict'), id, verdict: watchVerdict }),
  z.strictObject({ type: z.literal('question'), id, answer: questionAnswer }),
  z.strictObject({ type: z.literal('answer'), id, links: workflowLinks.optional(), text: z.string().min(1).max(256_000) }),
  /** S8-08: the runtime started and gave its tools. */
  z.strictObject({ type: z.literal('computer'), id, ready: z.boolean() }),
  /** S8-08: the runtime was ready before, but not in the thread of this turn, which goes on without it. */
  z.strictObject({ type: z.literal('computerLost'), id }),
  /** S8-08: Computer Use asks before each call in an app; nothing happens there until the core answers with the nonce. */
  z.strictObject({ type: z.literal('askComputer'), id, nonce: z.uuid(), ask: computerAsk }),
  /** The question is over without an answer: the turn ended or was stopped. */
  z.strictObject({ type: z.literal('askOver'), id, nonce: z.uuid() }),
  /** S8-07: the message the agent is writing, whole so far, and the tool it is using now; null when it has finished. */
  z.strictObject({ type: z.literal('progress'), id, text: z.string().max(256_000).optional(), step: chatStep.nullable().optional() }),
  z.strictObject({ type: z.literal('models'), id, models: codexModels }),
  z.strictObject({ type: z.literal('usage'), id, context: contextUsage }),
  z.strictObject({ type: z.literal('personalNotes'), id, lines: z.array(memoryText).max(100) }),
  /** The Codex thread behind a chat turn, so that the session can continue it later. */
  z.strictObject({ type: z.literal('thread'), id, thread: id }),
  z.strictObject({ type: z.literal('ok'), id }),
  z.strictObject({ type: z.literal('fault'), id: id.optional(), links: workflowLinks.optional(),
    code: z.enum(['offline', 'failed', 'unauthorized', 'busy', 'interrupted', 'cancelUnconfirmed', 'timeout']) }),
  z.strictObject({ type: z.literal('restarted') }),
  z.strictObject({ type: z.literal('terminalOutput'), terminal, data: z.base64().min(1).max(350_000) }),
  z.strictObject({ type: z.literal('terminalExit'), terminal, code: z.int().nullable() }),
]);
export type HostMessage = z.infer<typeof hostMessage>;
export type HostRequest = z.infer<typeof hostRequest>;

export const smokePrompt = 'Ответь одним словом «Готово». Не используй инструменты.';
