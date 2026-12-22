import { repositoryCommit, repositoryRef } from './repositories.ts';
import { z } from 'zod';
import { editableWorkflowId, graphRevision, plainInstruction, workflowLinks } from './workflows.ts';

export const chatRoute = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('personal') }),
  z.strictObject({ kind: z.literal('design') }),
  z.strictObject({ kind: z.literal('question'), project: repositoryRef.optional() }),
  z.strictObject({ kind: z.literal('process'), id: editableWorkflowId, version: graphRevision }),
  z.strictObject({ kind: z.literal('watch') }),
  z.strictObject({ kind: z.literal('mcp') }),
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
});
export const conversation = historyItem.extend({ messages: z.array(chatMessage).max(100) });
export type ChatRoute = z.infer<typeof chatRoute>;
export type ChatRouteOption = z.infer<typeof chatRouteOption>;
export type Citation = z.infer<typeof citation>;
export type ChatMessage = z.infer<typeof chatMessage>;
export type HistoryItem = z.infer<typeof historyItem>;
export type Conversation = z.infer<typeof conversation>;
export type SourceExcerpt = z.infer<typeof sourceExcerpt>;
