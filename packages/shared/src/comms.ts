import { citation } from './conversations.ts';
import { repositoryCommit } from './repositories.ts';
import { z } from 'zod';
import { credentialLiteral, decodeEscapes, sensitiveKey } from './sensitive.ts';
import { messageTrigger, commChannel, timeZoneName, digest, referenceName, workflowKey } from './workflows.ts';

// Subscription sources are intentionally separate from polled issue trackers.
// Provider credentials, server addresses and the owner's identity never cross IPC.
export { commChannel, type CommChannel } from './workflows.ts';
const stamp = z.int().min(0).max(253402214399999);
const version = z.int().positive();
const identity = { generation: z.int().nonnegative() };
const source = { channel: commChannel, connection: referenceName };
const id = z.uuid();
function safeText(text: string) {
  if (!text.trim() || text !== text.trim() || credentialLiteral(text) ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text.replace(/\n/g, ''))) return false;
  return [text, decodeEscapes(text)].every(s =>
    ![...s.matchAll(/\b([\w-]{1,160})["']?\s*[:=]\s*\S/g)].some(pair => sensitiveKey.test(pair[1]!)));
}
export const commText = z.string().min(1).max(4000).refine(safeText);
const label = commText.max(180).refine(value => !value.includes('\n') && !value.includes('://'));
const address = z.email().max(254).refine(safeText);
export const commThreadRef = z.string().min(1).max(170).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.+-]*(?:@[a-zA-Z0-9.-]+)?$/).refine(safeText);
const threadRef = commThreadRef;
const numeric = z.string().regex(/^[1-9][0-9]{0,18}$/);
export const telegramChatId = z.string().regex(/^-?[1-9][0-9]{0,18}$/);
export const commTarget = z.discriminatedUnion('channel', [
  z.strictObject({ channel: z.literal('mattermost'), connection: referenceName, room: referenceName,
    root: referenceName, space: z.enum(['direct','channel']), sender: z.enum(['user','bot']) })
    .refine(t => t.sender !== 'bot' || t.space === 'channel'),
  z.strictObject({ channel: z.literal('mail'), connection: referenceName, mailbox: address, from: address,
    recipient: address, subject: label, chain: threadRef, parent: threadRef, references: z.array(threadRef).max(32) })
    .refine(t => !t.references.includes(t.parent) && new Set(t.references).size === t.references.length),
  // Groups have negative chat ids in TDLib; the peer is the person who wrote.
  z.strictObject({ channel: z.literal('telegram'), connection: referenceName,
    chat: telegramChatId, peer: numeric, replyTo: numeric }),
]);
export type CommTarget = z.infer<typeof commTarget>;

export function commThreadKey(target: CommTarget) {
  const head = [target.channel, target.connection];
  switch (target.channel) {
    case 'mattermost': return JSON.stringify([...head, target.sender, target.space, target.room, target.root]);
    case 'mail': return JSON.stringify([...head, target.mailbox, target.chain]);
    case 'telegram': return JSON.stringify([...head, target.chat, target.peer]);
  }
}

export const commPost = z.strictObject({
  target: commTarget, externalId: threadRef, revision: version, at: stamp, author: label, actor: referenceName,
  subject: label, text: commText, kind: z.enum(['message','mention','manual','deleted','service']),
  self: z.boolean(), operation: id.optional(),
}).refine(({ target, self, externalId, operation, kind, subject }) => {
  if (operation && !self) return false;
  switch (target.channel) {
    case 'mattermost': return target.sender === 'bot' ? kind === 'service' || self : true;
    case 'mail': return (self || target.parent === externalId) && subject === target.subject && kind !== 'mention';
    case 'telegram': return (self || target.replyTo === externalId) && kind !== 'service';
  }
});
export type CommPost = z.infer<typeof commPost>;
export const commAnalysis = z.strictObject({
  group: z.enum(['draft','manual','info']), urgent: z.boolean(), reason: commText.max(500),
  workflow: workflowKey.optional(), draft: commText.optional(),
}).refine(r => (r.group === 'draft') === !!r.draft);
export type CommAnalysis = z.infer<typeof commAnalysis>;

export const commStatus = z.enum(['analyzing','draft','manual','info','review','later','queued','unknown','sent','rejected','failed','removed']);
export type CommStatus = z.infer<typeof commStatus>;
export const needsReply = (s: CommStatus) => ['draft','manual','review','unknown','failed'].includes(s);
export const commRef = z.strictObject({ id, version, digest });
export const commDecision = z.discriminatedUnion('decision', [
  commRef.extend({ decision: z.enum(['approve','reject','check','resume']) }),
  commRef.extend({ decision: z.literal('edit'), text: commText }),
  commRef.extend({ decision: z.literal('later'), until: stamp }),
]);
export type CommDecision = z.infer<typeof commDecision>;
export const commReceipt = z.strictObject({
  operation: id, digest, target: commTarget, message: threadRef, at: stamp,
});
export type CommReceipt = z.infer<typeof commReceipt>;
// Private transport capability. Only the main process constructs these jobs.
export const commDispatch = z.strictObject({
  operation: id, digest, target: commTarget, text: commText,
});
export type CommDispatch = z.infer<typeof commDispatch>;
// Limits come from the adapter, never from a renderer request.
const commWindow = z.strictObject({ max: z.int().positive().max(1000), windowMs: z.int().positive().max(86400000) });
export const commLimits = z.strictObject({ account: commWindow, chat: commWindow });
export type CommLimits = z.infer<typeof commLimits>;
export const commPause = z.strictObject({ retryAt: stamp });
export type CommOutcome = CommReceipt | 'unknown' | 'failed' | z.infer<typeof commPause>;
export const commRow = commRef.extend({
  channel: commChannel, status: commStatus, subject: label, author: label, at: stamp, urgent: z.boolean(),
  excerpt: commText.max(240), runId: id.optional(), service: z.literal(true).optional(),
});
export type CommRow = z.infer<typeof commRow>;
export const commDetail = commRow.extend({
  previous: z.strictObject({ author: label, text: commText, source: digest, target: commTarget }).optional(),
  posts: z.array(commPost).min(1).max(50), source: digest, target: commTarget, analysis: commAnalysis.optional(),
  draft: commText.optional(), receipt: commReceipt.optional(), approvedDigest: digest.optional(), operation: id.optional(), until: stamp.optional(),
}).refine(d => d.channel === d.target.channel &&
  (d.status !== 'later' || !!d.until) && (!d.until || d.status === 'sent' || d.status === 'later') &&
  (!d.previous || (['review','unknown'].includes(d.status) && commThreadKey(d.previous.target) === commThreadKey(d.target))) &&
  d.posts.every(p => commThreadKey(p.target) === commThreadKey(d.target)) &&
  d.posts.some(p => !p.self && JSON.stringify(p.target) === JSON.stringify(d.target)) &&
  !!d.operation === !!d.approvedDigest &&
  (['queued','unknown','sent','failed'].includes(d.status) === !!d.operation) &&
  (!d.receipt || d.receipt.digest === d.approvedDigest) &&
  (d.status === 'sent') === !!d.receipt && (!d.receipt || (d.receipt.operation === d.operation &&
    JSON.stringify(d.receipt.target) === JSON.stringify(d.target))));
export type CommDetail = z.infer<typeof commDetail>;
export const commQuery = z.strictObject({ ...identity, channel: commChannel.optional(), before: id.optional(), limit: z.int().min(1).max(50).optional() });
export type CommQuery = z.infer<typeof commQuery>;
const counts = z.record(commChannel, z.int().nonnegative());
export const commList = z.strictObject({ rows: z.array(commRow).max(50), next: id.nullable(), counts, pending: z.int().nonnegative() });
export type CommList = z.infer<typeof commList>;
export const commAccess = z.strictObject({
  ...source, revision: z.int().nonnegative(), enabled: z.boolean(), allowReply: z.boolean(),
}).refine(a => a.enabled || !a.allowReply);
export type CommAccess = z.infer<typeof commAccess>;
export const commProfile = z.strictObject({ channel: commChannel, purpose: z.enum(['personal','notices']) })
  .refine(item => item.purpose === 'personal' || item.channel === 'mattermost');
export type CommProfile = z.infer<typeof commProfile>;
// `signin` and `account`: Telegram waits for a sign-in in the settings, or another account signed in.
export const messageArea = z.strictObject({ trigger: messageTrigger, title: z.string().min(1).max(300).optional() });
export type MessageArea = z.infer<typeof messageArea>;
export const channelFailure = z.enum(['address', 'certificate', 'credentials', 'permissions', 'unreachable', 'incompatible',
  'signin', 'account', 'keychain']);
export type ChannelFailure = z.infer<typeof channelFailure>;
export const commAccount = commAccess.safeExtend({
  purpose: commProfile.shape.purpose, scope: z.array(label).min(1).max(12), lastSync: stamp.optional(),
  state: z.enum(['off','ready','unavailable','syncing']), issue: z.enum(['source','storage']).optional(),
  /** What a company server answered (S6-17.5); only next to an issue. */
  reason: channelFailure.optional(),
  imported: z.boolean(),
}).refine(value => (!value.reason || !!value.issue) && commProfile.safeParse({channel:value.channel,purpose:value.purpose}).success &&
  (value.state === 'unavailable') === !!value.issue && (value.state === 'off' ? !value.enabled : true));
export type CommAccount = z.infer<typeof commAccount>;
const commAuthor = z.enum(['user','bot']);
export const commCandidate = z.strictObject({
  runId: id, conversation: z.strictObject({ id, status: commStatus, sender: commAuthor }).optional(),
});
export type CommCandidate = z.infer<typeof commCandidate>;
export const commStyle = z.enum(['short','detailed','formal']);
export type CommStyle = z.infer<typeof commStyle>;
export const commLink = z.strictObject({
  kind: z.enum(['mr','issue','error','document']), id: referenceName, version,
  title: label, summary: commText.max(400), url: z.string().max(512).regex(/^https:\/\/[a-z0-9.-]+\/[a-zA-Z0-9_./-]+$/),
});
export type CommLink = z.infer<typeof commLink>;
export const commCode = z.strictObject({ project: workflowKey, revision: version, commit: repositoryCommit,
  citation, explanation: commText.max(800) });
export type CommCode = z.infer<typeof commCode>;
export const commPreview = z.strictObject({ text: commText, links: z.array(commLink).max(8) });
export const commHistoryEntry=z.strictObject({
  key:digest,at:stamp,actor:z.enum(['user','system']),
  kind:z.enum(['draft','edit','approve','reject','sent','later','resume']),
  version,digest,decision:id.optional(),operation:id.optional(),runId:id.optional(),
  log:z.strictObject({session:id,seq:version}).optional(),
});
export type CommHistoryEntry=z.infer<typeof commHistoryEntry>;
export const commHistory=z.strictObject({entries:z.array(commHistoryEntry).max(100),runs:z.array(id).max(50)});
export type CommHistory=z.infer<typeof commHistory>;
export const commView = commDetail.safeExtend({ sampleReply:z.literal(true).optional(),retryAt: stamp.optional(),
  links: z.array(commLink).max(8).optional(), codeAvailable: z.boolean().optional() });
export type CommView = z.infer<typeof commView>;
export const commRules = z.strictObject({
  revision: z.int().nonnegative(), review: z.enum(['off','all',...commChannel.options]),
  draftStatus: z.boolean(), daily: z.boolean(), timeZone: timeZoneName,
});
export type CommRules = z.infer<typeof commRules>;
export const defaultCommRules: CommRules = { revision:0,review:'off',draftStatus:true,daily:false,timeZone:'Europe/Moscow' };
export const commSchedule = z.strictObject({
  rules: commRules, next: stamp.nullable(),
  digest: z.strictObject({ at:stamp,rows:z.array(commRow).max(50) }).optional(),
});
export type CommSchedule = z.infer<typeof commSchedule>;
export const commRequests = {
  'comms.history': {args:z.tuple([z.strictObject({...identity,...commRef.shape})]),result:commHistory},
  'inbox.continueWatch': { args:z.tuple([z.strictObject({...identity,notice:commRef})]),result:id },
  'comms.sampleReply': { args: z.tuple([z.strictObject({...identity,...commRef.shape})]), result: z.null() },
  'inbox.replyToWatch': { args:z.tuple([z.strictObject({...identity,notice:commRef,item:commRef})]),result:id },
  'comms.areas': { args: z.tuple([]), result: z.array(messageArea).max(101) },
  'comms.rules': { args: z.tuple([z.strictObject(identity)]), result: commSchedule },
  'comms.setRules': { args: z.tuple([z.strictObject({ ...identity, rules: commRules })]), result: z.null() },
  'comms.rewrite': { args: z.tuple([z.strictObject({ ...identity, ...commRef.shape, style: commStyle })]), result: commPreview },
  'comms.verifyCode': { args: z.tuple([z.strictObject({ ...identity, ...commRef.shape })]), result: commCode },
  'comms.candidates': { args: z.tuple([z.strictObject(identity)]), result: z.array(commCandidate).max(100) },
  'comms.compose': { args: z.tuple([z.strictObject({ ...identity, runId: id, sender: commAuthor })]), result: id },
  'comms.accounts': { args: z.tuple([z.strictObject(identity)]), result: z.array(commAccount).max(16) },
  'comms.configure': { args: z.tuple([z.strictObject({ ...identity, access: commAccess })]), result: z.null() },
  'comms.refresh': { args: z.tuple([z.strictObject({ ...identity, channel: commChannel })]), result: z.null() },
  'comms.list': { args: z.tuple([commQuery]), result: commList },
  'comms.get': { args: z.tuple([z.strictObject({ ...identity, id })]), result: commView },
  'inbox.decideMessage': { args: z.tuple([z.strictObject({ ...identity, input: commDecision })]), result: z.null() },
};

// Private MessagePort protocol. A subscription belongs to one worker generation.
// Acknowledging a batch authorizes advancing only that subscription's cursor.
const link = { ...source, subscription: id };
const rpc = { jsonrpc: z.literal('2.0'), id };
export const commCommand = z.discriminatedUnion('method', [
  z.strictObject({ ...rpc, method: z.literal('comms.subscribe'), params: z.strictObject({ ...link, after: z.int().nonnegative() }) }),
  z.strictObject({ ...rpc, method: z.literal('comms.ack'), params: z.strictObject({ ...link, batch: id, next: version }) }),
  z.strictObject({ ...rpc, method: z.literal('comms.close'), params: z.strictObject(link) }),
]);
export const commBatch = z.strictObject({
  ...link, batch: id, after: z.int().nonnegative(), next: version, baseline: z.boolean(), posts: z.array(commPost).max(50),
}).refine(b => b.after < b.next && b.posts.every(p => p.target.channel === b.channel && p.target.connection === b.connection));
export const commUpdate = z.union([
  z.strictObject({ ...rpc, result: z.strictObject({ subscription: id, accepted: z.boolean() }) }),
  z.strictObject({ jsonrpc: rpc.jsonrpc, method: z.literal('comms.batch'), params: commBatch }),
]);
export type CommBatch = z.infer<typeof commBatch>;
export type CommCommand = z.infer<typeof commCommand>;
export type CommUpdate = z.infer<typeof commUpdate>;

// Telegram under the user's own account (S6-11). What the settings show while signing in: the
// step, and why the last answer was refused. The phone number, the code and the password go to
// TDLib and nowhere else: none of them is part of any state, log or IPC answer.
const loginError = z.enum(['phone', 'code', 'expired', 'password', 'flood', 'failed']);
const loginNote = { error: loginError.optional(), retryAt: stamp.optional() };
export const telegramLogin = z.discriminatedUnion('step', [
  z.strictObject({ step: z.literal('starting') }),
  z.strictObject({ step: z.literal('phone'), ...loginNote }),
  z.strictObject({ step: z.literal('code'), via: z.enum(['app', 'sms', 'call', 'other']),
    length: z.int().min(1).max(16).optional(), ...loginNote }),
  z.strictObject({ step: z.literal('password'), hint: label.max(64).optional(), ...loginNote }),
  z.strictObject({ step: z.literal('ready'), user: label.max(128) }),
  z.strictObject({ step: z.literal('unsupported'), reason: z.enum(['registration', 'email', 'other-device', 'other']) }),
  z.strictObject({ step: z.literal('closing') }),
  z.strictObject({ step: z.literal('closed') }),
]);
export const telegramAnswer = z.discriminatedUnion('step', [
  z.strictObject({ step: z.literal('phone'), phone: z.string().regex(/^\+?[0-9]{7,15}$/) }),
  z.strictObject({ step: z.literal('code'), code: z.string().regex(/^[\p{L}\p{N}]{1,16}(?: [\p{L}\p{N}]{1,16}){0,7}$/u) }),
  z.strictObject({ step: z.literal('password'), password: z.string().min(1).max(256) }),
]);
/** A chat to pick in the settings. Channels, bots, secret chats and Saved Messages are not offered. */
export const telegramChat = z.strictObject({ id: telegramChatId, title: label, kind: z.enum(['private', 'group']) });
/** The newest message read in each chosen chat. */
export const telegramCursor = z.record(telegramChatId, z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/))
  .refine(value => Object.keys(value).length <= 100);
export type TelegramLogin = z.infer<typeof telegramLogin>;
export type TelegramAnswer = z.infer<typeof telegramAnswer>;
export type TelegramChat = z.infer<typeof telegramChat>;
export type TelegramCursor = z.infer<typeof telegramCursor>;
