import { z } from 'zod';
import { credentialLiteral, decodeEscapes, sensitiveKey } from './sensitive.ts';
import { digest, workflowKey } from './workflows.ts';

// Scope comes from a closed vocabulary. Filesystem paths and owner identifiers
// are resolved by the core and never accepted in a renderer payload.
export const memoryScope = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('user') }),
  z.strictObject({ kind: z.literal('people') }),
  ...(['repo', 'agent', 'workflow', 'team'] as const).map(kind =>
    z.strictObject({ kind: z.literal(kind), key: workflowKey })),
]);
export const memoryId = z.string().regex(/^m-[a-z0-9][a-z0-9-]{0,62}$/).refine(value => !credentialLiteral(value));
const safe = (value: string) => !credentialLiteral(value) && !/[<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|\$\{/u.test(value) &&
  ![...decodeEscapes(value).matchAll(/([\w-]+)["']?\s*[:=]/g)].some(([, key]) => sensitiveKey.test(key!));
export const memoryText = z.string().min(1).max(1200).refine(value => value.trim() === value && safe(value));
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
  scope: memoryScope, revision: digest.nullable(), entries: z.array(memoryEntry).max(1000),
}).refine(doc => (doc.revision !== null || !doc.entries.length) &&
  new Set(doc.entries.map(entry => entry.id)).size === doc.entries.length &&
  doc.entries.every(entry => scopeName(entry.scope) === scopeName(doc.scope)));
export const memoryRef = z.strictObject({ id: memoryId, revision: digest });
export const indexedMemory = z.strictObject({
  entry: memoryEntry, revision: digest, lastRun: z.uuid().nullable(), lastUsed: z.iso.datetime().nullable(),
});
// A cleanup thread sees aggregated findings only. It cannot provide a
// filename, entry ID, destination, replacement contents or an approval.
export const cleanupIssue = z.enum(['duplicate', 'conflict', 'expired', 'unused']);
export const cleanupAdvice = z.strictObject({
  reasons: z.strictObject({
    duplicate: memoryText.max(150), conflict: memoryText.max(150),
    expired: memoryText.max(150), unused: memoryText.max(150),
  }),
});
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
  user: 'Предпочтения', workflow: 'Процессы', agent: 'Роли', repo: 'Репозитории', people: 'Люди', team: 'Команда',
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


export const memoryContext = memoryRef.extend({ scope: memoryScope, text: memoryText, source: memorySource });
export const memoryPacket = z.array(memoryContext).max(32).refine(entries =>
  new Set(entries.map(item => item.id)).size === entries.length &&
  entries.every(item => !item.source.internal && item.scope.kind !== 'people') &&
  JSON.stringify(entries).length <= 16_384);
export type MemoryPacket = z.infer<typeof memoryPacket>;


export const memoryQuery = memorySession.extend({
  kind: z.enum(['user', 'repo', 'team', 'agent', 'workflow', 'people']).optional(),
  // One area of the kind: a process, a role or a repository.
  key: workflowKey.optional(),
  id: memoryId.optional(), offset: z.int().nonnegative().max(1_000_000).optional(),
});
export type MemoryQuery = z.infer<typeof memoryQuery>;
export const memoryPage = z.strictObject({
  items: z.array(indexedMemory).max(500), total: z.int().nonnegative(), pending: z.int().nonnegative(),
  errors: z.array(z.string().regex(/^[a-z0-9:-]{1,60}$/)).max(200),
});
export const memoryUpdate = memoryRef.extend({
  text: memoryText, pinned: z.boolean(), expiresAt: z.iso.datetime().nullable(),
});
export type MemoryPage = z.infer<typeof memoryPage>;
export type MemoryUpdate = z.infer<typeof memoryUpdate>;

// Agents choose an intent. The core derives owner, role, project, workflow,
// originating step and external context from the active lease.
export const memoryToolInputs = {
  memory_search: z.strictObject({
    query: memoryText.max(160).refine(value => /[\p{L}\p{N}]/u.test(value)),
    kind: z.enum(['agent', 'workflow', 'repo', 'team', 'user']).optional(),
    limit: z.int().min(1).max(8).optional(),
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
