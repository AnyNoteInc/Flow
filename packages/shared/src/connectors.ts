import { visibleField } from './execution.ts';
import { sourceKind, plainInstruction, projectName, referenceName } from './workflows.ts';
import { z } from 'zod';
import { observabilityFailure, observabilityTool } from './observability.ts';
import { observabilityConnection, pollableConnection, serviceCheck } from './services.ts';
import { companyComment } from './issue-comments.ts';
import { companyCommit, companyMergeRequest, gitRevision, mergeRequest } from './delivery.ts';

// Projected subset of a Sentry issue response. Extra upstream fields never cross the utility process boundary.
export const sentryIssue = z.object({
  id: z.string().regex(/^[1-9][0-9]{0,15}$/),
  shortId: z.string().regex(/^[A-Z0-9]{1,20}-[A-Z0-9]{1,12}$/),
  project: z.object({ slug: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/) }),
  level: z.enum(['debug', 'info', 'warning', 'error', 'fatal']),
  status: z.enum(['unresolved', 'resolved', 'ignored']),
  title: z.string().trim().min(1).max(320),
  firstSeen: z.iso.datetime({ offset: true }),
  lastSeen: z.iso.datetime({ offset: true }),
  fingerprint: z.array(z.string().min(1).max(160)).max(8).optional(),
});
export const sentryCursor = z.string().regex(/^sample:[1-9]\d{2,9}$/);
export const sentryPage = z.strictObject({
  issues: z.array(sentryIssue).max(100), next: sentryCursor, more: z.boolean(),
});
/**
 * Position of a poll of a company system (S6-06): `at:<ms>[-<id>][.<ms>]`. Objects changed before
 * the first millisecond were read, and at it the objects up to this id. The last millisecond is
 * where the current pass started: changes since then are read from every object it reaches.
 * Recorded sources keep their own opaque counters.
 */
export const companyCursor = z.string().regex(/^at:[1-9][0-9]{12}(?:-[1-9][0-9]{0,14})?(?:\.[1-9][0-9]{12})?$/)
  .refine(value => !value.includes('.') || Number(value.split('.')[1]) <= Number(value.slice(3, 16)), 'A pass starts before its position');
export const connectorCursor = z.union([z.string().regex(/^[a-z0-9-]{1,20}:[1-9][0-9]{0,14}$/), companyCursor]);
export const sourceExample = z.discriminatedUnion('source', [
  z.strictObject({ source: z.literal('jira'), action: z.enum(['done', 'reopen', 'assign', 'field', 'comment', 'ownComment', 'jql']) }),
  z.strictObject({ source: z.literal('gitlab'), action: z.enum(['reply', 'ownComment', 'approved', 'merged', 'failed', 'passed']) }),
  z.strictObject({ source: z.literal('sentry'), action: z.enum(['created', 'regression', 'frequency']) }),
]);
const comment = { id: referenceName, text: plainInstruction.max(300) };
export const changePayload = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('issue.status'), status: referenceName }),
  z.strictObject({ kind: z.literal('issue.assignee'), assignee: referenceName }),
  z.strictObject({ kind: z.literal('issue.field'), field: visibleField, value: referenceName }),
  z.strictObject({ kind: z.literal('issue.comment'), ...comment }),
  z.strictObject({ kind: z.literal('jql.added'), issue: referenceName }),
  z.strictObject({ kind: z.literal('mr.comment'), ...comment }),
  z.strictObject({ kind: z.literal('mr.review'), status: z.enum(['approved', 'merged', 'changesRequested']) }),
  z.strictObject({ kind: z.literal('pipeline.status'), status: z.enum(['failed', 'success', 'running']) }),
  z.strictObject({ kind: z.literal('issue.regression') }),
  z.strictObject({ kind: z.literal('issue.frequency'), previous: z.int().nonnegative(), current: z.int().positive() })
    .refine(value => value.current > value.previous),
]);
export const sourceChange = z.strictObject({
  project: projectName, object: referenceName, actor: referenceName, revision: z.int().positive(),
  at: z.iso.datetime({ offset: true }), payload: changePayload, baseline: z.boolean().optional(),
});
export const sourcePage = z.strictObject({
  source: sourceKind, next: connectorCursor, more: z.boolean(),
  issues: z.array(sentryIssue).max(100).default([]), changes: z.array(sourceChange).max(100).default([]),
  /**
   * Links to the issues in the company's Sentry, built by the reader from the connection's address
   * (S6-09). A webhook or an API answer never sets a link: without one an issue keeps the sample host.
   */
  links: z.record(z.string().regex(/^[1-9][0-9]{0,15}$/), z.string().max(295)).optional(),
}).refine(page => page.issues.length + page.changes.length <= 100 && (page.source === 'sentry' || !page.issues.length) &&
  Object.keys(page.links ?? {}).every(id => page.issues.some(issue => issue.id === id)));
export const connectorRequest = z.strictObject({
  type: z.literal('read'), id: z.uuid(), source: sourceKind, after: connectorCursor.nullable(), example: sourceExample.optional(),
}).refine(value => !value.example || value.example.source === value.source);
export const connectorResponse = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('page'), id: z.uuid(), page: sourcePage }),
  z.strictObject({ type: z.literal('error'), id: z.uuid(), retryAfterSeconds: z.int().min(1).max(3600).optional(),
    /** What a company system answered, for «Настройки» (S6-17.2). */
    reason: serviceCheck.shape.result.exclude(['ok']).optional() }),
]);

// S6-17.2: the connectors process outside the test profile. The core sends the documents of the
// company connections it polls; the process reaches only their addresses and asks the core for the
// Authorization value of a connection on every request, so no token is kept there.
export const companyWorkerConfig = z.strictObject({
  type: z.literal('company.config'),
  connections: z.array(pollableConnection).max(3).refine(items => new Set(items.map(item => item.kind)).size === items.length),
});
export const companySecretRequest = z.strictObject({ type: z.literal('company.secret'), id: z.uuid(), name: referenceName });
export const companySecretReply = z.strictObject({
  type: z.literal('company.secret'), id: z.uuid(),
  authorization: z.string().regex(/^(?:Bearer|Basic|ApiKey) [A-Za-z0-9._~+/=-]{1,8192}$/).optional(),
});
export const companyCheckRequest = z.strictObject({ type: z.literal('company.check'), id: z.uuid(), name: referenceName });
export const companyCheckReply = z.strictObject({ type: z.literal('company.checked'), id: z.uuid(), check: serviceCheck });
// S6-17.4: the only writes of this process. The core sends one after an Inbox approval; each is safe to repeat.
const write = { id: z.uuid(), name: referenceName };
export const companyWrite = z.discriminatedUnion('type', [
  z.strictObject({ ...write, type: z.literal('company.commit'), input: companyCommit }),
  z.strictObject({ ...write, type: z.literal('company.mergeRequest'), input: companyMergeRequest }),
  z.strictObject({ ...write, type: z.literal('company.comment'), input: companyComment }),
]);
export const writeFailure = z.enum(['address', 'certificate', 'credentials', 'permissions', 'unreachable', 'incompatible', 'conflict', 'unconfirmed']);
export const companyWritten = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('company.committed'), id: z.uuid(), sha: gitRevision }),
  z.strictObject({ type: z.literal('company.opened'), id: z.uuid(), mr: mergeRequest }),
  z.strictObject({ type: z.literal('company.commented'), id: z.uuid(), comment: z.string().regex(/^[1-9][0-9]{0,18}$/) }),
  z.strictObject({ type: z.literal('company.refused'), id: z.uuid(), reason: writeFailure }),
]);
export type CompanyWrite = z.infer<typeof companyWrite>;
export type WriteFailure = z.infer<typeof writeFailure>;
export const companyWorkerRequest = z.discriminatedUnion('type', [companyWorkerConfig, companySecretReply, companyCheckRequest, ...companyWrite.options]);
// S6-17.6: a process of its own reads Grafana, Elasticsearch and Jaeger for agents. It gets a tool's
// checked arguments, builds the request itself and returns the bounded projection, never a raw answer.
export const companyQueryConfig = z.strictObject({ type: z.literal('company.config'), connections: z.array(observabilityConnection).max(64) });
export const companyQuery = z.strictObject({ type: z.literal('company.query'), id: z.uuid(), name: referenceName, tool: observabilityTool,
  input: z.record(z.string(), z.unknown()) });
export const companyAnswer = z.strictObject({ type: z.literal('company.answer'), id: z.uuid(),
  result: z.discriminatedUnion('ok', [z.strictObject({ ok: z.literal(true), data: z.record(z.string(), z.unknown()) }),
    z.strictObject({ ok: z.literal(false), failure: observabilityFailure })]) });
export const companyQueryRequest = z.discriminatedUnion('type', [companyQueryConfig, companySecretReply, companyCheckRequest, companyQuery]);
export type CompanyAnswer = z.infer<typeof companyAnswer>;
export type CompanyWorkerConfig = z.infer<typeof companyWorkerConfig>;
export type CompanySecretRequest = z.infer<typeof companySecretRequest>;
export type CompanyCheckReply = z.infer<typeof companyCheckReply>;
export type SourceKind = z.infer<typeof sourceKind>;
export type SourceExample = z.infer<typeof sourceExample>;
export type SourcePage = z.infer<typeof sourcePage>;
export type SourceChange = z.infer<typeof sourceChange>;
export type ChangePayload = z.infer<typeof changePayload>;

export type ConnectorRequest = z.infer<typeof connectorRequest>;
export type SentryIssue = z.infer<typeof sentryIssue>;
export type SentryPage = z.infer<typeof sentryPage>;
