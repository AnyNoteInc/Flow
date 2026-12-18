import { z } from 'zod';
import { memoryProposal, memoryScope, memoryText } from './memory.ts';
import { digest, graphRevision, referenceName, templateTopology, workflowKey } from './workflows.ts';

export const mailItem = z.strictObject({ id: referenceName, subject: memoryText.max(240), digest });
export const mailSnapshot = z.strictObject({
  id: z.uuid(), version: z.int().positive(), createdAt: z.iso.datetime(),
  runId: z.uuid(), step: z.uuid(), action: z.enum(['remember', 'trash']),
  letters: z.array(mailItem).min(1).max(100),
  notes: z.array(memoryProposal).max(100),
  files: z.array(z.strictObject({ scope: memoryScope, revision: digest.nullable() })).max(32),
}).refine(value => new Set(value.letters.map(letter => letter.id)).size === value.letters.length &&
  value.notes.every(note => note.source.kind === 'mail' && note.source.id === value.runId &&
    note.source.external === 'yes') &&
  (value.action === 'remember' ? !!value.notes.length && !!value.files.length : !value.notes.length && !value.files.length));
export const mailCard = z.strictObject({
  id: z.uuid(), version: z.int().positive(), digest, status: z.literal('pending'), createdAt: z.iso.datetime(), mail: mailSnapshot,
});
export const mailDecision = z.strictObject({
  id: z.uuid(), version: z.int().positive(), digest, decision: z.enum(['approve', 'reject']),
});
export const mailState = z.strictObject({
  workflow: workflowKey, version: graphRevision, topology: templateTopology,
  ready: z.boolean(), busy: z.boolean(), run: z.uuid().optional(),
  inbox: z.int().nonnegative(), trash: z.int().nonnegative(), ignored: z.int().nonnegative(),
});
export type MailItem = z.infer<typeof mailItem>;
export type MailCard = z.infer<typeof mailCard>;
export type MailDecision = z.infer<typeof mailDecision>;
export type MailSnapshot = z.infer<typeof mailSnapshot>;
export type MailState = z.infer<typeof mailState>;
