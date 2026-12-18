import { z } from 'zod';
import { memoryProposal, memoryScope, memoryText, scopeName } from './memory.ts';
import { digest, graphRevision, referenceName, templateTopology, workflowKey } from './workflows.ts';

export const mailItem = z.strictObject({ id: referenceName, subject: memoryText.max(240), digest });
export const mailSnapshot = z.strictObject({
  id: z.uuid(), version: z.int().positive(), createdAt: z.iso.datetime(),
  runId: z.uuid(), step: z.uuid(), action: z.enum(['remember', 'trash']),
  letters: z.array(mailItem).min(1).max(100),
  notes: z.array(memoryProposal).max(100),
  preserved: z.array(z.int().nonnegative()).max(100),
  files: z.array(z.strictObject({ scope: memoryScope, revision: digest.nullable() })).max(32),
}).refine(value => new Set(value.letters.map(letter => letter.id)).size === value.letters.length &&
  new Set(value.preserved).size === value.preserved.length &&
  value.preserved.every(i => i < value.notes.length && value.files.some(file =>
    file.revision !== null && scopeName(file.scope) === scopeName(value.notes[i]!.scope))) &&
  new Set(value.files.map(file => scopeName(file.scope))).size === value.files.length &&
  new Set(value.notes.map(note => scopeName(note.scope))).size === value.files.length &&
  new Set(value.notes.map(note => JSON.stringify([scopeName(note.scope), note.text]))).size === value.notes.length &&
  value.notes.every(note => note.source.kind === 'mail' && note.source.id === value.runId &&
    note.source.external === 'yes' && value.files.some(file => scopeName(file.scope) === scopeName(note.scope))) &&
  (value.action === 'remember' ? !!value.notes.length && !!value.files.length : !value.notes.length && !value.files.length));
export const mailCard = z.strictObject({
  id: z.uuid(), version: z.int().positive(), digest, status: z.literal('pending'), createdAt: z.iso.datetime(), mail: mailSnapshot,
}).refine(card => card.mail.id === card.id && card.mail.version === card.version && card.mail.createdAt === card.createdAt);
const mailVersion = z.strictObject({ id: z.uuid(), version: z.int().positive(), digest });
export const mailDecision = z.discriminatedUnion('decision', [
  mailVersion.extend({ decision: z.enum(['approve', 'reject']) }),
  mailVersion.extend({ decision: z.literal('edit'), texts: z.array(memoryText).min(1).max(100) }),
]);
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
