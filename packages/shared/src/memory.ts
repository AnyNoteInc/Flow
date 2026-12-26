import { z } from 'zod';
import { credentialLiteral, decodeEscapes, sensitiveKey } from './sensitive.ts';
import { digest, workflowKey } from './workflows.ts';

// Scope comes from a closed vocabulary. Filesystem paths and owner identifiers
// are resolved by the core and never accepted in a renderer payload.
export const memoryScope = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('user') }),
  z.strictObject({ kind: z.literal('people') }),
  // A matter of the person (S8-09), such as «Почта» or a project. Its title is written in its file.
  ...(['repo', 'agent', 'workflow', 'team', 'topic'] as const).map(kind =>
    z.strictObject({ kind: z.literal(kind), key: workflowKey })),
]);
export const memoryId = z.string().regex(/^m-[a-z0-9][a-z0-9-]{0,62}$/).refine(value => !credentialLiteral(value));
const safe = (value: string) => !credentialLiteral(value) && !/[<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|\$\{/u.test(value) &&
  ![...decodeEscapes(value).matchAll(/([\w-]+)["']?\s*[:=]/g)].some(([, key]) => sensitiveKey.test(key!));
export const memoryText = z.string().min(1).max(1200).refine(value => value.trim() === value && safe(value));
export const memoryTitle = z.string().min(1).max(80).refine(value => value.trim() === value && safe(value) && /[\p{L}\p{N}]/u.test(value));
export const memorySource = z.strictObject({
  kind: z.enum(['run', 'step', 'inbox', 'chat', 'log', 'file', 'mail', 'message', 'cleanup']),
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/).refine(safe),
  external: z.enum(['yes', 'no', 'unknown']),
  decision:z.uuid().optional(), step: z.uuid().optional(), session: z.uuid().optional(), seq: z.int().positive().optional(),
  repo: workflowKey.optional(),
  internal: z.boolean(),
}).refine(value => !value.internal || !!value.repo)
  .refine(value=>value.kind==='message' ? !!value.decision && z.uuid().safeParse(value.id).success &&
    value.external==='yes' && !value.internal && !value.repo && !value.step && !value.session && !value.seq : !value.decision);
export const memoryProposal = z.strictObject({
  scope: memoryScope, source: memorySource, by: workflowKey,
  category: z.enum(['fact', 'lesson', 'preference']), text: memoryText,
});
// Structural guard only. The core also requires a new, authenticated
// receipt from a successful local diagnostic. Matching strings are not proof.
export function localFactEligible({ scope, by, category, source }: MemoryProposal) {
  return by === 'engine' && category === 'fact' && source.external === 'no' && !source.internal &&
    source.kind === 'step' && !!source.step && z.uuid().safeParse(source.id).success &&
    !source.session && !source.seq && (scope.kind === 'workflow' || scope.kind === 'agent' ||
      scope.kind === 'repo' && scope.key === source.repo);
}
export const memoryEntry = memoryProposal.extend({
  id: memoryId, confirmedBy: z.enum(['user', 'rule', 'team', 'file']),
  confirmedAt: z.iso.datetime(), pinned: z.boolean(), expiresAt: z.iso.datetime().nullable(),
}).refine(entry => entry.confirmedBy !== 'rule' || localFactEligible(entry));
export const memoryDocument = z.strictObject({
  scope: memoryScope, revision: digest.nullable(), entries: z.array(memoryEntry).max(1000), title: memoryTitle.optional(),
}).refine(doc => doc.title === undefined || doc.scope.kind === 'topic').refine(doc => (doc.revision !== null || !doc.entries.length) &&
  new Set(doc.entries.map(entry => entry.id)).size === doc.entries.length &&
  doc.entries.every(entry => scopeName(entry.scope) === scopeName(doc.scope)));
export const memoryRef = z.strictObject({ id: memoryId, revision: digest });
export const indexedMemory = z.strictObject({
  entry: memoryEntry, revision: digest, lastRun: z.uuid().nullable(), lastUsed: z.iso.datetime().nullable(),
  // The code of its repository stays on this computer: the note is for the person only, no agent gets it.
  closed: z.literal(true).optional(),
});
export const cleanupIssue = z.enum(['duplicate', 'conflict', 'expired', 'unused']);
export type CleanupIssue = z.infer<typeof cleanupIssue>;
export const cleanupTarget = z.strictObject({
  id: memoryId, operation: z.enum(['replace', 'forget']), before: memoryText, issue: cleanupIssue,
  keep: z.strictObject({ id: memoryId, text: memoryText }).optional(),
});
export const memoryCandidate = z.strictObject({
  id: z.uuid(), proposal: memoryProposal, reason: memoryText.max(500),
  fileRevision: digest.nullable(), version: z.int().positive(), digest, createdAt: z.iso.datetime(),
  target: cleanupTarget.optional(),
});
export const memoryUsage = z.strictObject({ thread: z.uuid(), run: z.uuid(), id: memoryId, revision: digest });
export const processMemorySettings = z.strictObject({
  budget: z.int().min(0).max(16_384),
  automatic: z.array(z.enum(['agent', 'workflow', 'repo'])).max(3).refine(items => new Set(items).size === items.length),
  cleanup: z.boolean(), weekday: z.int().min(1).max(7), hour: z.int().min(0).max(23),
});
export const defaultProcessMemory = processMemorySettings.parse({ budget: 4000, automatic: [], cleanup: true, weekday: 1, hour: 9 });
export type MemoryScope = z.infer<typeof memoryScope>;
export type MemorySource = z.infer<typeof memorySource>;
export type MemoryEntry = z.infer<typeof memoryEntry>;
export type MemoryRef = z.infer<typeof memoryRef>;
export type MemoryProposal = z.infer<typeof memoryProposal>;
export type MemoryDocument = z.infer<typeof memoryDocument>;
export type MemoryCandidate = z.infer<typeof memoryCandidate>;
export type IndexedMemory = z.infer<typeof indexedMemory>;
export type MemoryUsage = z.infer<typeof memoryUsage>;
export type ProcessMemorySettings = z.infer<typeof processMemorySettings>;

export function scopeName(scope: MemoryScope): string {
  return 'key' in scope ? scope.kind + ':' + scope.key : scope.kind;
}
/** What the person calls an area. The search knows an area by the same word. */
export const memoryAreaNames: Record<MemoryScope['kind'], string> = {
  user: 'Предпочтения', workflow: 'Процессы', agent: 'Роли', repo: 'Репозитории', people: 'Люди', team: 'Команда', topic: 'Дела',
};

export const memorySession = z.strictObject({ generation: z.int().nonnegative() });
export const memoryPreferences = z.strictObject({
  value: processMemorySettings, revision: z.int().nonnegative(),
});
export const configureMemory = memorySession.extend(memoryPreferences.shape);
export type MemoryPreferences = z.infer<typeof memoryPreferences>;
const origin = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('codex') }),
  z.strictObject({ kind: z.literal('chat'), run: z.uuid() }),
  z.strictObject({ kind: z.literal('manual'), scope: memoryScope }),
  z.strictObject({ kind:z.literal('message'),id:z.uuid(),decision:z.uuid(),version:z.int().positive(),digest }),
  z.strictObject({ kind: z.literal('step'), run: z.uuid(), step: z.uuid() }),
  z.strictObject({ kind: z.literal('log'), run: z.uuid(), session: z.uuid(), seq: z.int().positive() }),
]);
export const suggestMemory = memorySession.extend({ origin, text: memoryText });
export const memoryCard = memoryCandidate.extend({
  kind: z.literal('memory'), status: z.enum(['pending', 'applying']),
});
export const memoryDecision = z.strictObject({
  id: z.uuid(), version: z.int().positive(), digest,
  decision: z.enum(['approve', 'reject', 'edit']), text: memoryText.optional(),
}).refine(value => (value.decision === 'edit') === (value.text !== undefined));
// `closed`: the repository of the process does not lend its code to Codex, so its notes are not kept either.
export const memoryOutcome = z.enum(['pending', 'accepted', 'rejected', 'draft', 'duplicate', 'conflict', 'closed']);
export type SuggestMemory = z.infer<typeof suggestMemory>;
export type MemoryCard = z.infer<typeof memoryCard>;
export type MemoryDecision = z.infer<typeof memoryDecision>;
export type MemoryOutcome = z.infer<typeof memoryOutcome>;

// What the person or the agent wrote, as it is. The core turns it into the text of a note.
const rawText = z.string().min(1).max(20_000);
/** Why a note was not saved: something the person can act on, never an internal error. */
export const memoryRefusal = z.enum([
  'text', 'long', 'secret', 'duplicate', 'area', 'changed', 'full', 'file']);
export type MemoryRefusal = z.infer<typeof memoryRefusal>;
const refused = z.strictObject({ ok: z.literal(false), reason: memoryRefusal });
export const memoryChange = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), id: memoryId, scope: memoryScope }), refused,
]);
export type MemoryChange = z.infer<typeof memoryChange>;
/** The person's own note. It is saved at once: nobody else has to approve it. */
export const addMemory = memorySession.extend({
  // An area from `memory.areas`, or a new matter by its title.
  target: z.union([memoryScope, z.strictObject({ kind: z.literal('topic'), title: rawText })]),
  text: rawText, expiresAt: z.iso.datetime().nullable().optional(),
  // The saved chat the text comes from, when the person keeps an answer of it.
  session: z.uuid().optional(),
});
export type AddMemory = z.infer<typeof addMemory>;

/** S8-09: all notes of one `memory_save`. The person reads them on one card and decides once. */
export const memoryBatch = z.strictObject({
  id: z.uuid(), version: z.int().positive(), digest, createdAt: z.iso.datetime(),
  scope: z.strictObject({ kind: z.literal('topic'), key: workflowKey }), title: memoryTitle,
  by: workflowKey, source: memorySource, expiresAt: z.iso.datetime().nullable(),
  items: z.array(z.strictObject({ id: memoryId, text: memoryText })).min(1).max(100),
}).refine(({ items }) => new Set(items.map(item => item.id)).size === items.length);
export const memoryBatchCard = z.strictObject({ ...memoryBatch.shape,
  kind: z.literal('memoryBatch'), status: z.enum(['pending', 'applying']) });
export const memoryBatchDecision = z.strictObject({
  id: z.uuid(), version: z.int().positive(), digest, decision: z.enum(['approve', 'reject']),
  // What the person left on the card, with their corrections. Without it everything is saved as shown.
  items: z.array(z.strictObject({ id: memoryId, text: rawText })).min(1).max(100).optional(),
}).refine(value => value.decision === 'approve' || !value.items);
export const memoryBatchResult = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), outcome: z.enum(['saved', 'rejected']) }),
  // `item` is the note on the card the reason is about.
  refused.extend({ item: memoryId.optional() }),
]);
export type MemoryBatch = z.infer<typeof memoryBatch>;
export type MemoryBatchCard = z.infer<typeof memoryBatchCard>;
export type MemoryBatchDecision = z.infer<typeof memoryBatchDecision>;
export type MemoryBatchResult = z.infer<typeof memoryBatchResult>;

export const memoryContext = memoryRef.extend({ scope: memoryScope, text: memoryText, source: memorySource });
export const memoryPacket = z.array(memoryContext).max(32).refine(entries =>
  new Set(entries.map(item => item.id)).size === entries.length &&
  entries.every(item => !item.source.internal && !['people', 'topic'].includes(item.scope.kind)) &&
  JSON.stringify(entries).length <= 16_384);
export type MemoryPacket = z.infer<typeof memoryPacket>;


export const memoryQuery = memorySession.extend({
  kind: z.enum(['user', 'repo', 'team', 'agent', 'workflow', 'people', 'topic']).optional(),
  // One area of the kind: a matter, a process, a role or a repository.
  key: workflowKey.optional(),
  id: memoryId.optional(), offset: z.int().nonnegative().max(1_000_000).optional(),
});
export type MemoryQuery = z.infer<typeof memoryQuery>;
/** A file of the memory folder that is not read, or not completely. The core makes the name; it is only shown. */
export const memoryProblem = z.strictObject({
  file: z.string().min(1).max(300), line: z.int().positive().optional(),
  // name: not a name of an area; area: written for another area; text: lines that cannot be notes; duplicate: an id
  // that is already taken; secret: lines with a password or key; size: more than 1 MB; unreadable: a link, another
  // encoding or no access.
  reason: z.enum(['name', 'area', 'text', 'duplicate', 'secret', 'size', 'unreadable']),
});
export type MemoryProblem = z.infer<typeof memoryProblem>;
export const memoryPage = z.strictObject({
  items: z.array(indexedMemory).max(500), total: z.int().nonnegative(), pending: z.int().nonnegative(),
  problems: z.array(memoryProblem).max(200),
});
export const memoryAreaRow = z.strictObject({
  scope: memoryScope, title: z.string().min(1).max(120), count: z.int().nonnegative(), changedAt: z.iso.datetime().nullable(),
  /** Its repository does not lend its code to Codex: the notes are for the person only. */
  closed: z.literal(true).optional(),
});
/** Everything the person can choose from. Without `ready` the notes are closed and the state says why. */
export const memoryAreas = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('ready'), areas: z.array(memoryAreaRow).max(2000), pending: z.int().nonnegative(),
    problems: memoryPage.shape.problems }),
  // Nobody is signed in with ChatGPT, or the folder belongs to another ChatGPT user.
  z.strictObject({ state: z.enum(['signedOut', 'otherOwner']) }),
]);
export type MemoryAreaRow = z.infer<typeof memoryAreaRow>;
export type MemoryAreas = z.infer<typeof memoryAreas>;
export const memoryUpdate = memoryRef.extend({
  text: rawText, pinned: z.boolean(), expiresAt: z.iso.datetime().nullable(),
});
export type MemoryPage = z.infer<typeof memoryPage>;
export type MemoryUpdate = z.infer<typeof memoryUpdate>;

// Files Codex keeps for itself: of the chats and of the runs of processes. They are shown as they are and never changed.
export const codexStore = z.enum(['chat', 'processes']);
export type CodexStore = z.infer<typeof codexStore>;
const codexPath = z.string().min(1).max(500);
export const codexFile = z.strictObject({ path: codexPath, size: z.int().nonnegative(), changedAt: z.iso.datetime() });
export const codexFiles = z.strictObject({ stores: z.array(z.strictObject({ store: codexStore,
  // signedOut: sign in first; otherAccount: kept for another account.
  state: z.enum(['ready', 'signedOut', 'otherAccount', 'unavailable']), files: z.array(codexFile).max(500) })).length(2) });
export const codexFileRef = memorySession.extend({ store: codexStore, path: codexPath });
export const codexFileText = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), text: z.string().max(1_100_000), changedAt: z.iso.datetime() }),
  z.strictObject({ ok: z.literal(false), reason: z.enum(['closed', 'gone', 'unreadable']) }),
]);
export const codexHits = z.array(z.strictObject({ store: codexStore, path: codexPath, line: z.int().positive(),
  fragment: z.string().max(400) })).max(100);
export type CodexFiles = z.infer<typeof codexFiles>;
export type CodexFileRef = z.infer<typeof codexFileRef>;
export type CodexFileText = z.infer<typeof codexFileText>;
export type CodexHits = z.infer<typeof codexHits>;
export const memoryPlace = memorySession.extend({ place: z.enum(['flow', 'chat', 'processes']) });

// Agents choose an intent. The core derives owner, role, project, workflow,
// originating step and external context from the active lease.
const toolArea = z.enum(['agent', 'workflow', 'repo', 'team', 'user', 'topic']);
export const memoryToolInputs = {
  memory_search: z.strictObject({
    query: memoryText.max(160).refine(value => /[\p{L}\p{N}]/u.test(value)),
    kind: toolArea.optional(),
    limit: z.int().min(1).max(8).optional(),
  }),
  memory_get: z.strictObject({ ids: z.array(memoryId).min(1).max(8) }),
  memory_list: z.strictObject({ kind: toolArea.optional(), topic: rawText.max(200).optional() }),
  // Long or untidy text is accepted here and cleaned by the core: one «<» must not lose the whole summary.
  memory_save: z.strictObject({
    topic: rawText.max(200).describe('Название дела, например «Почта»'),
    items: z.array(rawText.max(6000)).min(1).max(20).describe('Одна мысль или одно письмо в каждой записи, с датой и источником'),
    until: z.iso.date().optional().describe('До какого дня записи нужны'),
  }),
  memory_propose: z.strictObject({
    kind: z.enum(['agent', 'workflow', 'repo']),
    category: z.enum(['fact', 'lesson']), text: memoryText, reason: memoryText.max(500),
  }),
};

// A reflection is not allowed to introduce an arbitrary scope, project,
// source identifier or authority to change a file.
export const memoryLesson = z.strictObject({
  target: z.enum(['author', 'process']),
  category: z.enum(['lesson', 'preference']),
  text: memoryText.max(400),
  reason: memoryText.max(240),
});
export const lessonsOutput = z.strictObject({ proposals: z.array(memoryLesson).max(3) });
export type MemoryLesson = z.infer<typeof memoryLesson>;
