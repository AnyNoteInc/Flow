import { codexEffort, codexModel } from './preferences.ts';
import { repositoryBranch, repositoryCommit, repositoryRef } from './repositories.ts';
import { z } from 'zod';
import { editableWorkflowId, graphRevision, plainInstruction, workflowLinks } from './workflows.ts';

export const chatRoute = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('personal') }),
  z.strictObject({ kind: z.literal('design') }),
  z.strictObject({ kind: z.literal('question'), project: repositoryRef.optional() }),
  z.strictObject({ kind: z.literal('process'), id: editableWorkflowId, version: graphRevision }),
  z.strictObject({ kind: z.literal('watch') }),
  z.strictObject({ kind: z.literal('mcp') }),
  /** S7-11: a session in a branch of the person's own repository, in its working copy. */
  // S7-11: a session in Flow's branch of the person's own repository. The names are for showing; the core checks them.
  z.strictObject({ kind: z.literal('branch'), branch: z.uuid(), name: repositoryBranch, repository: z.string().min(1).max(255) }),
]);
export const chatRouteOption = chatRoute.options[3].extend({ name: plainInstruction.max(100) });
export const sampleQuestion = 'Почему возврат не проходит после удаления заказа?';
export const questionFile = z.enum(['src/RefundService.ts', 'src/CancelService.ts']);
export const citation = z.strictObject({ file: questionFile, line: z.int().min(1).max(50) });
export const questionAnswer = z.strictObject({ text: plainInstruction, references: z.array(citation).min(1).max(8) });
export const sourceExcerpt = citation.extend({ start: z.int().positive(), lines: z.array(z.string().max(300)).max(15) });
export const chatMessage = z.strictObject({ role: z.enum(['user', 'assistant']), text: z.string().min(1).max(256_000),
  /** S8-07: the core wrote it to the agent after the person decided on a card; nobody typed it. */
  decision: z.literal(true).optional(),
  /** S8-08: the core's own word about a card or a program: a card that ran out, a program closed to the agent. */
  notice: z.literal(true).optional(),
  commit: repositoryCommit.optional(), links: workflowLinks.optional(), references: questionAnswer.shape.references.optional() });
/** S8-07: the tool the agent is using now. `title` is what the agent says the call is for: its words, shown as such. */
export const chatStep = z.strictObject({ server: z.string().min(1).max(100), tool: z.string().min(1).max(100), title: z.string().min(1).max(200).optional() });
/** What the open turn shows while it runs: the text written so far and the step. */
export const chatProgress = z.strictObject({ text: z.string().max(256_000).optional(), step: chatStep.optional() });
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
/** A file a session's working copy changed against its HEAD (S7-05). Lines are missing for a binary or large file. */
export const changedFile = z.strictObject({
  path: z.string().min(1).max(4096), status: z.enum(['added', 'modified', 'deleted', 'typechange']), binary: z.boolean(),
  added: z.int().nonnegative().optional(), removed: z.int().nonnegative().optional(), large: z.literal(true).optional(),
  /** A repository the agent made inside the copy: shown, never entered and never committed. */
  nested: z.literal(true).optional(),
});
/** A working copy the session touched: for now the worktree of a run it started. */
export const workingCopyChanges = z.strictObject({
  id: z.uuid(), title: z.string().min(1).max(200), files: z.array(changedFile).max(500), truncated: z.boolean(),
});
export const fileDiff = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('text'), text: z.string().max(262_144) }),
  z.strictObject({ kind: z.literal('binary') }),
  z.strictObject({ kind: z.literal('large') }),
]);
export const conversation = historyItem.extend({ messages: z.array(chatMessage).max(100) });
export type ChatRoute = z.infer<typeof chatRoute>;
export type ChatRouteOption = z.infer<typeof chatRouteOption>;
export type Citation = z.infer<typeof citation>;
export type ChatMessage = z.infer<typeof chatMessage>;
export type ChatStep = z.infer<typeof chatStep>;
export type ChatProgress = z.infer<typeof chatProgress>;
export type HistoryItem = z.infer<typeof historyItem>;
export type HistoryFilter = z.infer<typeof historyFilter>;
export type SessionChange = z.infer<typeof sessionChange>;
export type SessionModel = z.infer<typeof sessionModel>;
export type ContextUsage = z.infer<typeof contextUsage>;
export type ChangedFile = z.infer<typeof changedFile>;
export type WorkingCopyChanges = z.infer<typeof workingCopyChanges>;
export type FileDiff = z.infer<typeof fileDiff>;
export type Conversation = z.infer<typeof conversation>;
export type SourceExcerpt = z.infer<typeof sourceExcerpt>;
