import { codexEffort, codexModel } from './preferences.ts';
import { repositoryCommit, repositoryRef } from './repositories.ts';
import { z } from 'zod';
import { editableWorkflowId, graphRevision, plainInstruction, workflowLinks } from './workflows.ts';

export const chatRoute = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('personal') }),
  z.strictObject({ kind: z.literal('design') }),
  z.strictObject({ kind: z.literal('question'), project: repositoryRef.optional() }),
  z.strictObject({ kind: z.literal('process'), id: editableWorkflowId, version: graphRevision }),
  z.strictObject({ kind: z.literal('watch') }),
]);
export const chatRouteOption = chatRoute.options[3].extend({ name: plainInstruction.max(100) });
export const sampleQuestion = 'Почему возврат не проходит после удаления заказа?';
export const questionFile = z.enum(['src/RefundService.ts', 'src/CancelService.ts']);
export const citation = z.strictObject({ file: questionFile, line: z.int().min(1).max(50) });
export const questionAnswer = z.strictObject({ text: plainInstruction, references: z.array(citation).min(1).max(8) });
export const sourceExcerpt = citation.extend({ start: z.int().positive(), lines: z.array(z.string().max(300)).max(15) });
export const chatMessage = z.strictObject({ role: z.enum(['user', 'assistant']), text: z.string().min(1).max(256_000),
  commit: repositoryCommit.optional(), links: workflowLinks.optional(), references: questionAnswer.shape.references.optional() });
export const historyItem = z.strictObject({
  id: z.uuid(), route: chatRoute, updatedAt: z.iso.datetime(), title: z.string().max(140),
  pinned: z.boolean(), archived: z.boolean(),
});
/** Which sessions the list shows (S7-03). The query looks at titles and messages. */
export const historyFilter = z.strictObject({ query: z.string().trim().max(200).optional(), archived: z.boolean().optional() });
export const sessionChange = z.strictObject({
  title: z.string().trim().min(1).max(140).optional(), pinned: z.boolean().optional(), archived: z.boolean().optional(),
}).refine(change => Object.values(change).some(value => value !== undefined), 'Nothing to change');
/** How long a removed session can be brought back. After it the text and the Codex threads are deleted. */
export const sessionUndoMs = 15_000;
/** The model and effort chosen for a session (S7-04). Without a choice Codex takes its own defaults. */
export const sessionModel = z.strictObject({ model: codexModel, effort: codexEffort.optional() });
/** How much of the model's context the last answer took, as Codex reports it. */
export const contextUsage = z.strictObject({ tokens: z.int().nonnegative(), window: z.int().positive().optional() });
export const conversation = historyItem.extend({ messages: z.array(chatMessage).max(100) });
export type ChatRoute = z.infer<typeof chatRoute>;
export type ChatRouteOption = z.infer<typeof chatRouteOption>;
export type Citation = z.infer<typeof citation>;
export type ChatMessage = z.infer<typeof chatMessage>;
export type HistoryItem = z.infer<typeof historyItem>;
export type HistoryFilter = z.infer<typeof historyFilter>;
export type SessionChange = z.infer<typeof sessionChange>;
export type SessionModel = z.infer<typeof sessionModel>;
export type ContextUsage = z.infer<typeof contextUsage>;
export type Conversation = z.infer<typeof conversation>;
export type SourceExcerpt = z.infer<typeof sourceExcerpt>;
