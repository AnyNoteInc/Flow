import { commRequests,commRef } from './comms.ts';
import { portableCollections, transferName, importPreview, importChoice, importReport } from './transfer.ts';
import { editExternalPermission, toolCard, toolChoice, toolMatrix } from './tool-access.ts';
import { serverAuthentication, serverDecision, serverDirectory, serverImports } from './trust.ts';
import { repositoryCommit, repositoryRef, repositoryRegistry, repositorySave } from './repositories.ts';
import { localCommitId, localFolderAdded, localFolderRef, localFolders, localNodeRef, localRepository } from './local-folders.ts';
import {
  branchChanges, branchCommitInput, branchFile, branchFolder, branchListing, branchPath, branchPushCard, branchPushDecision, branchPushOutcome, branchSave, commandKind,
  fileVersion, localAuthor, localBranchRef, localBranchesResult, maxEditedFile, repositoryCommands,
} from './local-branches.ts';
import {
  commandHints, commitChanges, commitPage, foundFiles, gitPath, knownBranches, maxCommits, repositoryActivity, repositoryFile, repositoryListing,
  repositoryStats, viewAnswer,
} from './local-history.ts';
import { mailCard, mailDecision, mailState } from './mail.ts';
import { profileQuery, profileRead, profileAction, profileSave, profileDirectory, profileCard, profileRow } from './profiles.ts';
import { teamList, teamAction, material } from './packages.ts';
import { processMemorySettings, memoryPreferences, configureMemory, memoryPage, memoryQuery, memoryUpdate, memoryRef, addMemory, memoryAreas, memoryBatchCard, memoryBatchDecision, memoryBatchResult, memoryChange, memoryPlace, codexFileRef, codexFiles, codexFileText, codexHits, indexedMemory, memorySession, memoryCard, memoryDecision, memoryOutcome, suggestMemory } from './memory.ts';
import { backupList, backupRef, standardLimits, watchLimits, runRetentionDays, workspaceLocation, accessEdit, accessSettings, storageSummary, backupFile, resetResult } from './access.ts';
import { codexModels, presets, defaultPresets, shortcuts, shortcutDefaults, fileArea, systemPreview, previewResult, noticeKind, systemSettings } from './preferences.ts';
import { observationInput, observationPatch, observationPicked, observationProbe, observationProgram, observationReading, observationResult, observationToolChoice, observationView } from './observation-records.ts';
import { observationRule, observationSubject } from './observations.ts';
import { externalLimit } from './tools.ts';
import { watchProposalCard, watchCard, watchDecision, watchInput, watchPatch, watchRef, watchView, watchHit } from './watches.ts';
import { sourceExample } from './connectors.ts';
import { chatRoute, chatRouteOption, chatMessage, chatProgress, citation, sourceExcerpt, conversation, historyFilter, historyItem, sessionModel, contextUsage, workingCopyChanges, fileDiff, sessionChange } from './conversations.ts';
import { branchTerminal, maxTerminals, terminalInfo, terminalInput, terminalOutput, terminalScreen, terminalSize } from './terminal.ts';
import { browserAccount, browserAction, browserAddress, browserCard, browserChoice, browserLogin, browserPlace, browserOpened, browserSite, browserSiteKey,
  browserSitePolicy, browserSiteRule, browserState, maxBrowserAccounts, maxBrowserCards, maxBrowserLogins, maxBrowserSites } from './browser.ts';
import { computerCard, computerChoice, computerOutcome, computerRule, computerUseStatus, maxComputerCards, maxComputerRules } from './computer.ts';
import { processMemoryAccount } from './codex-profiles.ts';
import { serviceCheck } from './services.ts';
import { extensionUsage } from './extensions.ts';
import { companyConnectionList, companyConnectionSave, companyConnectionSaveResult, companyConnectionRemove, companyConnectionRemoveResult } from './company-connections.ts';
import { telegramChatList, telegramLeft, telegramSession, telegramSubmit } from './company-comms.ts';
import { z } from 'zod';
import { scheduleView, scheduleDates, scheduleTrigger, scheduleControl, triggerInput } from './schedules.ts';
import { routeResult, routeRule } from './routing.ts';
import { commandCard, commandDecision } from './workflow-tools.ts';
import { createProcess } from './process-templates.ts';
import { digest, editorResult, assistantReply, assistantRequest, publicationCard, publicationDecision, workflowDocument, workflowTestTarget, workflowValidation, workflowTestInput, workflowTestReport, workflowTestResult, workflowTestStep, workflowBlock, graphRevision, graphStep, publishInput, removeDraft, removeResult, restoreDraft, revisionRef, templateTopology, workflowRecord, editableWorkflowId, saveDraftInput, versionedWorkflow, workflowKey, referenceName } from './workflows.ts';
import { executionMode, runStatus, runPriority, processEvent } from './execution.ts';
import { deploymentMode, teamApprovalContent, teamEnrollInput, teamOverview, deploymentView } from './team-core.ts';
import { issueComment, issueCommentDecision, issueCommentRequest } from './issue-comments.ts';
import { delivery, deliveryTarget, preparedDraft } from './delivery.ts';
import { updatesStatus } from './updates.ts';

const id = z.string().min(1).max(256);
const refName = z.string().min(1).max(255);
const text = z.string().min(1);
const timestamp = z.iso.datetime({ offset: true });
const authMethod = z.enum(['chatgpt', 'apiKey']);
const authStatus = z.strictObject({
  available: z.boolean(),
  method: authMethod.nullable(),
  provider: z.enum(['openai', 'internal']).optional(),
  version: id.optional(),
  mode: z.enum([...executionMode.options, 'smoke']).optional(),
  pending: z.boolean().optional(),
  loginError: z.enum(['credentials', 'failed']).optional(),
  memoryAccess: z.enum(['ready', 'unavailable', 'differentAccount', 'managed']).optional(),
  online: z.boolean().optional(),
});
const chatIdentity = z.strictObject({ threadId: id, generation: z.int().nonnegative() });
const chatState = chatIdentity.extend({
  busy: z.boolean(),
  memoryEnabled: z.boolean(),
  memoryAvailable: z.boolean(),
  messages: z.array(chatMessage).max(100),
  route: chatRoute.optional(),
  /** The saved session this chat writes to; it appears in the list with its first message (S7-03). */
  session: z.uuid().optional(),
  title: historyItem.shape.title.optional(),
  model: sessionModel.optional(),
  context: contextUsage.optional(),
  /** S8-07: the session holds pages, letters or answers of servers, so Codex does not remember it. */
  external: z.literal(true).optional(),
  /** What the running turn shows, for a window opened meanwhile; later changes come as `chat.progress`. */
  progress: chatProgress.optional(),
  /** Grows with every change of the account: the interface drops what it showed to the previous owner. */
  epoch: z.int().nonnegative().optional(),
  error: z.enum(['failed', 'interrupted', 'cancelUnconfirmed', 'memorySync', 'timeout', 'offline', 'unauthorized']).optional(),
});

const fileError = z.strictObject({
  path: text,
  line: z.int().positive().optional(),
  message: text,
});
const configReport = z.strictObject({
  loaded: z.array(text),
  pending: z.array(text),
  errors: z.array(fileError),
});
export const settingsGroup = z.enum([
  'general', 'codex', 'computerUse', 'agents', 'memory', 'mcp', 'connectors',
  'repos', 'workflows', 'watches', 'permissions', 'packages', 'data', 'updates',
]);
// Only explicitly supported, non-secret settings may cross the bridge.
export const maxProcessSlots = 64; // Matches the maximum number of simultaneous node bridge calls.
export const slotCount = z.int().positive().max(maxProcessSlots);
export const maxLogRetentionDays = 3650;
const settingsValues = z.strictObject({
  language: z.enum(['ru', 'system']),
  layout: z.enum(['auto', 'expanded', 'compact']),
  shortcuts, tray: z.boolean(), presets, watchLimits, runRetentionDays, workspace: workspaceLocation,
  theme: z.enum(['system', 'light', 'dark']),
  notifications: z.boolean(),
  launchAtLogin: z.boolean(),
  slots: slotCount,
  logLevel: z.enum(['info', 'debug']),
  logRetentionDays: z.int().positive().max(maxLogRetentionDays),
  updateChannel: z.enum(['pilot', 'stable']), updateCheck: z.boolean(), updateDownload: z.boolean(),
  memoryEnabled: z.boolean(),
  memoryDisableOnExternalContext: z.literal(true),
  memoryMinRemaining: z.int().min(0).max(100),
}).partial();
const patches = {
  general: settingsValues.pick({ language: true, theme: true, notifications: true, launchAtLogin: true,
    layout: true, shortcuts: true, tray: true }),
  codex: settingsValues.pick({ slots: true, presets: true }),
  memory: settingsValues.pick({ memoryEnabled: true, memoryDisableOnExternalContext: true, memoryMinRemaining: true }),
  data: settingsValues.pick({ logLevel: true, logRetentionDays: true, workspace: true, runRetentionDays: true }),
  watches: settingsValues.pick({ watchLimits: true }),
  updates: settingsValues.pick({ updateChannel: true, updateCheck: true, updateDownload: true }),
};
export const portableSettings = z.strictObject({
  format: z.literal(1),
  general: patches.general.required(), codex: patches.codex.required(),
  memory: patches.memory.required(), processes: processMemorySettings,
  data: patches.data.omit({ workspace: true }).required(),
  watches: patches.watches.required(),
  // S8-01: a file written before the switches appeared has only the channel, and one without a chosen channel does not name it.
  updates: patches.updates.extend({ updateCheck: z.boolean().default(true), updateDownload: z.boolean().default(true) }),
  ...portableCollections.shape,
});
export type PortableSettings = z.infer<typeof portableSettings>;
const settingsArgs = z.union([
  z.tuple([z.literal('general'), patches.general]),
  z.tuple([z.literal('codex'), patches.codex]),
  z.tuple([z.literal('memory'), patches.memory]),
  z.tuple([z.literal('data'), patches.data]),
  z.tuple([z.literal('updates'), patches.updates]),
  z.tuple([z.literal('watches'), patches.watches]),
]).refine(([, patch]) => Object.keys(patch).length > 0 &&
  Object.values(patch).every(value => value !== undefined));

export const settingsDefaults = {
  general: { language: 'ru', theme: 'light', notifications: true, launchAtLogin: false,
    layout: 'auto', shortcuts: shortcutDefaults, tray: false },
  codex: { slots: 1, presets: defaultPresets },
  watches: { watchLimits: standardLimits },
  data: { logLevel: 'info', logRetentionDays: 30, workspace: 'workspace', runRetentionDays: 30 },
  // The personal prototype excludes external tool data from all memory generation.
  memory: { memoryEnabled: true, memoryDisableOnExternalContext: true, memoryMinRemaining: 30 },
  // The channel comes from the running build until the person chooses one (S8-14).
  updates: { updateCheck: true, updateDownload: true },
} satisfies Partial<Record<z.infer<typeof settingsGroup>, z.infer<typeof settingsValues>>>;


const memoryStatus = z.strictObject({ enabled: z.boolean(), available: z.boolean() });

import { activityQuery, activityReport, dayQuery, dayReport } from './activity.ts';

const logLevel = z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']);
const logSource = z.strictObject({ id, updatedAt: timestamp.optional(), archived: z.boolean().optional(), kind: z.enum(['session', 'run', 'thread', 'process']) });
const logListFilter = logSource.pick({ kind: true }).partial();
export const logQuery = z.strictObject({
  source: id,
  kind: logSource.shape.kind.optional(),
  seq: z.int().positive().optional(),
  run: z.uuid().optional(),
  thread: z.uuid().optional(),
  emitter: id.optional(),
  level: logLevel.optional(),
  repo: id.optional(),
  workflowId: id.optional(),
  text: text.max(512).optional(),
  cursor: z.string().regex(/^(?:0|[1-9][0-9]{0,15})$/).refine(value => Number.isSafeInteger(Number(value))).optional(),
  cursorSession: z.uuid().optional(),
});
const logLine = z.strictObject({
  seq: z.int().positive().optional(),
  ts: timestamp,
  level: logLevel,
  source: id,
  session: id,
  run: z.uuid().optional(),
  thread: z.uuid().optional(),
  event: id,
  msg: text,
  data: z.record(z.string(), z.json()).optional(),
});

export const engineStatus = z.strictObject({
  state: z.enum(['unavailable', 'starting', 'ready', 'recovering', 'failed', 'stopped']),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  slots: slotCount,
  reason: z.enum(['component', 'storage', 'boot', 'health', 'profile']).optional(),
});
export type EngineStatus = z.infer<typeof engineStatus>;

export const runId = z.uuid();
export const workflowId = workflowKey;
export const executionId = z.string().regex(/^[1-9][0-9]{0,18}$/);
export const stepKind = z.enum(['dispatch', 'checkout', 'develop', 'review', 'permission', 'verify', 'approval', 'decision',
  'publish', 'draft', 'cleanup', ...graphStep.options]);
export const runStep = z.strictObject({
  id: runId, runId, nodeId: workflowKey.optional(), kind: stepKind, status: runStatus, startedAt: timestamp, finishedAt: timestamp.nullable(),
  model: id.nullable(), threadId: id.nullable(), summary: text.max(500).nullable(),
}).refine(step => graphStep.safeParse(step.kind).success === (step.nodeId !== undefined));
export const runSummary = z.strictObject({
  id: runId, workflowId, version: graphRevision.optional(), retryOf: runId.optional(), priority: runPriority, status: runStatus, event: processEvent,
  createdAt: timestamp, startedAt: timestamp.nullable(), finishedAt: timestamp.nullable(),
}).refine(run => ['sentry-fix', 'engine-check'].includes(run.workflowId) === (run.version === undefined));
export const runDetail = runSummary.safeExtend({ conversationId:runId.optional(), controlRevision: z.int().nonnegative(), steps: z.array(runStep).max(100), delivery: delivery.optional() });
export type ProcessEvent = z.infer<typeof processEvent>;
export type RunStatus = z.infer<typeof runStatus>;
export type WorkflowId = z.infer<typeof workflowId>;
export type RunStep = z.infer<typeof runStep>;
export type StepKind = z.infer<typeof stepKind>;
export type RunSummary = z.infer<typeof runSummary>;
export type RunDetail = z.infer<typeof runDetail>;

const counter = z.int().nonnegative();
export const queueControl = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('pause'), paused: z.boolean(), revision: counter }),
  z.strictObject({ kind: z.literal('priority'), runId, priority: runPriority, revision: counter }),
  z.strictObject({ kind: z.literal('cancel'), runId, revision: counter }),
]);
const overviewEntry = z.strictObject({
  id: runId, revision: counter, workflowId, title: text.max(320), source: processEvent.shape.source,
  project: processEvent.shape.project, version: z.int().positive().nullable(), status: runStatus, priority: runPriority,
  created: counter, ended: counter.nullable(), step: stepKind.nullable(), card: runId.nullable(),
});
export const queueOverview = z.strictObject({
  slots: slotCount, draining: counter, paused: z.boolean(), revision: counter, now: counter,
  screen: z.strictObject({ runId, manual: z.boolean() }).nullable(),
  totals: z.strictObject({ running: counter, waiting: counter, replies: counter, queued: counter, completed: counter, errors: counter }),
  runs: z.array(overviewEntry).max(400),
  periods: z.array(z.strictObject({
    runId, since: counter, until: counter.nullable(), phase: z.enum(['queued', 'running', 'waiting', 'reply']),
  })).max(5000),
});
export type QueueControl = z.infer<typeof queueControl>;
export type QueueOverview = z.infer<typeof queueOverview>;
export type OverviewEntry = z.infer<typeof overviewEntry>;

export const pngData = z.string().min(34).max(2_800_000).regex(/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/);
export const screenView = z.strictObject({
  runId, threadId: runId, mode: z.literal('replay'), state: z.enum(['running', 'pausing', 'paused', 'resuming', 'done', 'stopped']),
  revision: z.int().positive(), frame: pngData.nullable(),
  actions: z.array(text.max(180)).max(24), next: text.max(180).nullable(),
});
export type ScreenView = z.infer<typeof screenView>;
const screenCommand = screenView.pick({ runId: true, threadId: true, revision: true });
export type ScreenCommand = z.infer<typeof screenCommand>;
export const evidence = z.strictObject({
  key: z.enum(['before', 'after']), label: text.max(100), digest: z.string().regex(/^[a-f0-9]{64}$/),
});
export const verification = z.strictObject({
  mode: z.enum(['skipped', 'replay', 'passed', 'failed']),
  message: text.max(240), screenshots: z.array(evidence).max(2),
  // S7-13: a live check in a tab of the built-in browser has pictures only while the panel showed the tab.
}).refine(({ mode, screenshots }) => mode === 'skipped' ? screenshots.length === 0 :
  (mode !== 'replay' && screenshots.length === 0) ||
  (screenshots[0]?.key === 'before' && screenshots[1]?.key === 'after' && screenshots[0].digest !== screenshots[1].digest));
const draft = z.string().trim().min(1).max(2000);
export const approvalContent = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('change'), issue: id, project: id, round: z.int().min(1).max(3),
    proof: z.strictObject({ author: runId, reviewer: runId, digest }).refine(row => row.author !== row.reviewer).optional(),
    diff: text.max(32768), report: text.max(500), review: text.max(500),
    tests: z.array(text.max(240)).min(1).max(12), verification, draft,
    target: deliveryTarget.optional(), // Existing pre-delivery cards cannot authorize publication.
  }),
  z.strictObject({ kind: z.literal('computer'), threadId: runId, action: text.max(320),
    // S6-17.3d3: outside the test profile the approval also starts the repository's application, without a sandbox.
    // Its files are the approved ones in a new checkout, where the setup command runs first (S6-15).
    launch: z.strictObject({ setup: text.max(160).optional(), command: text.max(160), address: text.max(200), diff: text.max(32768) }).optional() }),
]);
export const inboxSnapshot = z.strictObject({
  id: runId, runId, title: processEvent.shape.title, createdAt: timestamp, version: z.int().positive(),
  status: z.enum(['pending', 'approved', 'returned', 'rejected', 'expired']),
  content: approvalContent,
});
export const inboxItem = inboxSnapshot.extend({ digest: z.string().regex(/^[0-9a-f]{64}$/) });
/**
 * A card of the team inbox. The sequence grows with every change of the card on the server,
 * so a desktop that follows the cursor sees each card once and then its later states.
 */
export const teamInboxItem = inboxSnapshot.extend({
  content: teamApprovalContent, digest, location: z.literal('team'), server: z.uuid(), sequence: z.int().positive(),
});
/** The same revision check as a local decision, addressed to one team server. A team card is approved or rejected. */
export const teamDecision = z.strictObject({
  server: z.uuid(),
  decision: z.strictObject({ id: runId, version: z.int().positive(), digest, decision: z.enum(['approve', 'reject']) }),
});
export const teamInboxPage = z.strictObject({ items: z.array(teamInboxItem).max(50), next: z.int().nonnegative(), more: z.boolean() })
  .refine(page => page.items.every((item, i) => i === 0 || item.sequence > page.items[i - 1]!.sequence), 'Unordered page')
  .refine(page => page.items.length === 0 || page.next === page.items.at(-1)!.sequence, 'Cursor must follow the last card');
/** What the desktop core answers a decision on a team card; the renderer shows the reason. */
export const teamDecisionResult = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), item: teamInboxItem }),
  z.strictObject({ ok: z.literal(false), reason: z.enum(['unauthorized', 'unreachable', 'stale', 'unknown']) }),
]);
export type TeamInboxItem = z.infer<typeof teamInboxItem>;
export type TeamDecision = z.infer<typeof teamDecision>;
export type TeamInboxPage = z.infer<typeof teamInboxPage>;
export type TeamDecisionResult = z.infer<typeof teamDecisionResult>;
const inboxFilter = inboxItem.pick({ status: true, runId: true }).partial();
const revision = inboxItem.pick({ id: true, version: true, digest: true });
export const decision = z.discriminatedUnion('decision', [
  revision.extend({ decision: z.literal('approve') }),
  revision.extend({ decision: z.literal('reject') }),
  revision.extend({ decision: z.literal('return'), patch: z.string().trim().min(1).max(1000) }),
  revision.extend({ decision: z.literal('edit'), patch: draft }),
]);
export type Verification = z.infer<typeof verification>;
export type ApprovalContent = z.infer<typeof approvalContent>;
export type InboxDecision = z.infer<typeof decision>;
const workflow = z.strictObject({
  id, name: text, draft: z.boolean(),
  state: z.enum(['loading', 'active', 'lastValid', 'unavailable', 'invalid', 'offline']),
  blocked: workflowBlock.optional(),
});
export type WorkflowSummary = z.infer<typeof workflow>;
const watchSession = z.strictObject({ generation: z.int().nonnegative() });


// Arguments travel as tuples. A command returning Promise<void> sends null on the wire.
const none = z.tuple([]);
const byId = z.tuple([id]);
const done = z.null();
const created = z.strictObject({ id });

export const requests = {
  'engine.status': { args: none, result: engineStatus },
  'auth.signOut': { args: z.tuple([z.strictObject({ pendingOnly: z.boolean() })]), result: authStatus },
  'auth.status': { args: none, result: authStatus },
  'auth.signIn': { args: z.tuple([z.strictObject({ method: authMethod })]), result: authStatus },
  'computerUse.status': { args: none, result: computerUseStatus },
  /** Looks at everything again: the person has just installed or updated something. */
  'computerUse.check': { args: none, result: computerUseStatus },
  'computerUse.openSettings': { args: z.tuple([z.enum(['screen', 'accessibility'])]), result: done },
  /** S8-08: the programs the agent has asked about, and what the person decided about each for good. */
  'computerUse.apps': { args: none, result: z.array(computerRule).max(maxComputerRules) },
  'computerUse.setApp': { args: z.tuple([computerRule.omit({ name: true })]), result: done },
  'updates.status': { args: none, result: updatesStatus },
  // S8-01: the core knows the only address; the renderer never names a version, a file or a place.
  'updates.check': { args: none, result: updatesStatus },
  'updates.download': { args: none, result: updatesStatus },
  'updates.cancel': { args: none, result: updatesStatus },
  'updates.install': { args: none, result: done },
  'updates.openPage': { args: none, result: done },
  'settings.get': { args: z.tuple([settingsGroup]), result: settingsValues },
  'settings.set': { args: settingsArgs, result: done },
  /** The Codex models of the signed-in account; empty in the test profile. */
  'settings.models': { args: none, result: codexModels },
  'settings.access': { args: none, result: accessSettings },
  'settings.editAccess': { args: z.tuple([accessEdit]), result: accessSettings },
  // S6-17.1: company connections; secret values go in once and never come back.
  'company.connections.list': { args: none, result: companyConnectionList },
  'company.connections.save': { args: z.tuple([companyConnectionSave]), result: companyConnectionSaveResult },
  'company.connections.remove': { args: z.tuple([companyConnectionRemove]), result: companyConnectionRemoveResult },
  // S6-17.2: through the connectors process, to the connection's own address.
  'company.connections.check': { args: z.tuple([referenceName]), result: serviceCheck },
  // S6-17.5b: signing in to Telegram. The phone, the code and the password go to TDLib and never come back.
  'company.telegram.session': { args: z.tuple([referenceName]), result: telegramSession },
  'company.telegram.answer': { args: z.tuple([telegramSubmit]), result: telegramSession },
  'company.telegram.chats': { args: z.tuple([referenceName]), result: telegramChatList },
  'company.telegram.logOut': { args: z.tuple([referenceName]), result: telegramLeft },
  'settings.storage': { args: none, result: storageSummary },
  'settings.backup': { args: none, result: backupFile },
  'settings.backups': { args: z.tuple([memorySession]), result: backupList },
  'settings.restore': { args: z.tuple([memorySession.extend({ ref: backupRef })]), result: resetResult },
  'settings.reset': { args: none, result: resetResult },
  'settings.system': { args: none, result: systemSettings },
  'settings.preview': { args: z.tuple([systemPreview]), result: previewResult },
  'settings.exportGroup': { args: z.tuple([settingsGroup]), result: z.string().regex(/^exports\/[a-zA-Z]+-[a-f0-9-]{36}\.toml$/) },
  'config.openArea': { args: z.tuple([fileArea]), result: done },
  'settings.export': { args: none, result: transferName },
  'settings.applyImport': { args: z.tuple([importChoice]), result: importReport },
  'settings.cancelImport': { args: z.tuple([importChoice]), result: done },
  'settings.import': { args: z.tuple([transferName]), result: importPreview },
  'config.report': { args: none, result: configReport },
  'config.openFolder': { args: none, result: done },
  'config.trust': { args: byId, result: done },
  'memory.suggest': { args: z.tuple([suggestMemory]), result: memoryOutcome },
  'inbox.memory': { args: z.tuple([memorySession]), result: z.array(memoryCard).max(150) },
  'inbox.decideMemory': { args: z.tuple([memorySession.extend({ input: memoryDecision })]), result: memoryOutcome },
  'inbox.memoryBatches': { args: z.tuple([memorySession]), result: z.array(memoryBatchCard).max(150) },
  'inbox.decideMemoryBatch': { args: z.tuple([memorySession.extend({ input: memoryBatchDecision })]), result: memoryBatchResult },
  'memory.used': { args: z.tuple([memorySession.extend({ run: z.uuid() })]), result: z.array(indexedMemory).max(100) },
  'mail.status': { args: z.tuple([memorySession]), result: mailState },
  'mail.start': { args: z.tuple([memorySession.extend({ version: graphRevision })]), result: z.strictObject({ runId }) },
  'inbox.mail': { args: z.tuple([memorySession]), result: z.array(mailCard).max(100) },
  'inbox.decideMail': { args: z.tuple([memorySession.extend({ input: mailDecision })]), result: done },
  'mcp.permissions': { args: z.tuple([memorySession]), result: toolMatrix },
  'mcp.setPermission': { args: z.tuple([editExternalPermission]), result: toolMatrix },
  /** S6-17.4b: comments for the company Jira that wait for the person, and the sent ones. */
  'inbox.comments': { args: z.tuple([memorySession]), result: z.array(issueComment).max(100) },
  'inbox.proposeComment': { args: z.tuple([issueCommentRequest]), result: issueComment },
  'inbox.decideComment': { args: z.tuple([issueCommentDecision]), result: issueComment },
  'inbox.tools': { args: z.tuple([memorySession]), result: z.array(toolCard).max(80) },
  'inbox.decideTool': { args: z.tuple([toolChoice]), result: done },
  'inbox.browser': { args: z.tuple([memorySession]), result: z.array(browserCard).max(maxBrowserCards) },
  'inbox.decideBrowser': { args: z.tuple([browserChoice]), result: done },
  /** S8-08: what the agent waits for in the programs of this Mac. */
  'inbox.computer': { args: z.tuple([memorySession]), result: z.array(computerCard).max(maxComputerCards) },
  'inbox.decideComputer': { args: z.tuple([computerChoice]), result: computerOutcome },
  'inbox.pushes': { args: z.tuple([memorySession]), result: z.array(branchPushCard).max(50) },
  'inbox.decidePush': { args: z.tuple([branchPushDecision]), result: branchPushOutcome },
  'inbox.browserPreview': { args: z.tuple([browserChoice.omit({ decision: true })]), result: pngData },
  'packages.list': { args: z.tuple([memorySession.extend({ project: workflowKey.optional() })]), result: teamList },
  'packages.decide': { args: z.tuple([teamAction]), result: teamList },
  'packages.draft': { args: z.tuple([memorySession.extend({ project: workflowKey.optional(), item: material })]), result: versionedWorkflow },
  'profiles.list': { args: z.tuple([profileQuery]), result: profileDirectory },
  'profiles.get': { args: z.tuple([profileRead]), result: profileCard },
  'profiles.save': { args: z.tuple([profileSave]), result: profileRow },
  'profiles.review': { args: z.tuple([profileAction]), result: profileRow },
  'memory.settings': { args: z.tuple([memorySession]), result: memoryPreferences },
  'memory.configure': { args: z.tuple([configureMemory]), result: memoryPreferences },
  'memory.codex.status': { args: none, result: memoryStatus },
  'memory.codex.setForThread': { args: z.tuple([id, z.boolean()]), result: done },
  'memory.codex.reset': { args: none, result: done },
  'memory.codex.files': { args: z.tuple([memorySession]), result: codexFiles },
  'memory.codex.read': { args: z.tuple([codexFileRef]), result: codexFileText },
  'memory.codex.search': { args: z.tuple([memorySession.extend({ text: text.max(240) })]), result: codexHits },
  'memory.openFolder': { args: z.tuple([memoryPlace]), result: done },
  'memory.areas': { args: z.tuple([memorySession]), result: memoryAreas },
  'memory.add': { args: z.tuple([addMemory]), result: memoryChange },
  // S6-14: Codex memory of process runs in state/codex-runs, apart from the chat.
  'memory.processes.status': { args: none, result: z.strictObject({ account: processMemoryAccount }) },
  'memory.processes.login': { args: none, result: done },
  'memory.processes.logout': { args: none, result: done },
  'memory.processes.reset': { args: none, result: done },
  'memory.list': { args: z.tuple([memoryQuery]), result: memoryPage },
  'memory.search': { args: z.tuple([memoryQuery.extend({ text: text.max(240) })]), result: memoryPage },
  'memory.update': { args: z.tuple([memorySession.extend({ input: memoryUpdate })]), result: memoryChange },
  'memory.forget': { args: z.tuple([memorySession.extend({ input: memoryRef })]), result: memoryChange },
  'activity.day': { args: z.tuple([dayQuery]), result: dayReport },
  'activity.query': { args: z.tuple([activityQuery]), result: activityReport },
  'logs.list': { args: z.tuple([logListFilter.optional()]), result: z.array(logSource) },
  'logs.query': { args: z.tuple([logQuery]), result: z.array(logLine) },
  'logs.exportForSupport': { args: z.tuple([z.union([z.literal('current'), z.uuid()])]), result: z.string().regex(/^logs\/support\/[0-9a-f-]{36}-[0-9a-f-]{36}\.tar\.gz$/) },
  'inbox.commands': { args: none, result: z.array(commandCard) },
  'inbox.retryCommand': { args: z.tuple([z.uuid()]), result: commandCard },
  'inbox.decideCommand': { args: z.tuple([commandDecision]), result: commandCard },
  'inbox.publications': { args: none, result: z.array(publicationCard) },
  'inbox.decidePublication': { args: z.tuple([publicationDecision]), result: publicationCard },
  'inbox.list': { args: z.tuple([inboxFilter.optional()]), result: z.array(inboxItem) },
  'inbox.drafts': { args: none, result: z.array(z.strictObject({ runId, result: preparedDraft })).max(100) },
  'inbox.preview': { args: z.tuple([revision.extend({ key: evidence.shape.key })]), result: pngData },
  'inbox.decide': { args: z.tuple([decision]), result: done },
  'runs.start': {
    args: z.tuple([z.strictObject({ workflowId, priority: runPriority.optional(), version: graphRevision.optional() })
      .refine(value => ['sentry-fix', 'engine-check'].includes(value.workflowId) === (value.version === undefined))]),
    result: z.strictObject({ runId }),
  },
  'runs.overview': { args: none, result: queueOverview },
  'runs.control': { args: z.tuple([queueControl]), result: done },
  'runs.list': { args: none, result: z.array(runSummary).max(100) },
  'runs.get': { args: z.tuple([runId]), result: runDetail },
  /** The runs of one process, newest first (S8-11); `runs.list` holds the last hundred of all. */
  'runs.recent': { args: z.tuple([z.strictObject({ workflowId, limit: z.int().min(1).max(100) })]), result: z.array(runSummary).max(100) },
  /** The whole answer of a block: `summary` of the step is its first 500 characters. Null when there is none, or it is not for this account. */
  'runs.output': { args: z.tuple([z.strictObject({ runId, stepId: runId })]), result: z.string().max(65_536).nullable() },
  /** The merge request of a run in the browser; the core takes the address from its own receipt (S6-17.4). */
  'runs.openMergeRequest': { args: z.tuple([runId]), result: done },
  'runs.cancel': { args: z.tuple([runId]), result: done },
  'chat.targets': { args: none, result: z.array(chatRouteOption) },
  'chat.route': { args: z.tuple([chatIdentity.extend({ route: chatRoute })]), result: chatState },
  'chat.history': { args: z.tuple([chatIdentity.extend(historyFilter.shape)]), result: z.array(historyItem).max(200) },
  'chat.open': { args: z.tuple([chatIdentity.extend({ id: z.uuid() })]), result: chatState },
  'chat.update': { args: z.tuple([chatIdentity.extend({ id: z.uuid(), change: sessionChange })]), result: historyItem },
  'chat.remove': { args: z.tuple([chatIdentity.extend({ id: z.uuid() })]), result: z.strictObject({ until: timestamp }) },
  'chat.restore': { args: z.tuple([chatIdentity.extend({ id: z.uuid() })]), result: historyItem },
  'chat.archive': { args: z.tuple([chatIdentity.extend({ id: z.uuid() })]), result: conversation },
  'chat.excerpt': { args: z.tuple([chatIdentity.extend({ citation, archive: z.uuid().optional(), commit: repositoryCommit.optional() })]), result: sourceExcerpt },
  'chat.send': { args: z.tuple([chatIdentity.extend({ requestId: z.uuid().optional(), text: text.max(16_000).refine(value => value.trim().length > 0) })]), result: done },
  /** The choice counts from the next message (S7-04). */
  'chat.model': { args: z.tuple([chatIdentity.extend(sessionModel.shape)]), result: chatState },
  /** The working copies of the open session and what changed in them (S7-05). */
  'chat.changes': { args: z.tuple([chatIdentity]), result: z.array(workingCopyChanges).max(12) },
  'chat.diff': { args: z.tuple([chatIdentity.extend({ copy: z.uuid(), path: z.string().min(1).max(4096) })]), result: fileDiff },
  /** S7-06: the person's terminals in the working copies of the open session. */
  'terminal.list': { args: z.tuple([chatIdentity]), result: z.array(terminalInfo).max(maxTerminals) },
  'terminal.open': { args: z.tuple([chatIdentity.extend({ copy: z.uuid(), size: terminalSize })]), result: terminalInfo },
  'terminal.attach': { args: z.tuple([chatIdentity.extend({ id: z.uuid() })]), result: terminalScreen },
  'terminal.input': { args: z.tuple([terminalInput]), result: done },
  'terminal.resize': { args: z.tuple([z.strictObject({ id: z.uuid(), size: terminalSize })]), result: done },
  'terminal.close': { args: z.tuple([z.strictObject({ id: z.uuid() })]), result: done },
  /** S7-07: the browser built into the window. Its tabs live in the core, the window only shows the chosen one. */
  'browser.state': { args: none, result: browserState },
  /** `link`: the address comes from a text the person clicked, such as an agent's answer, and not from their typing. */
  'browser.open': { args: z.tuple([z.strictObject({ address: browserAddress, link: z.literal(true).optional() })]), result: browserOpened },
  'browser.navigate': { args: z.tuple([z.strictObject({ id: z.uuid(), address: browserAddress })]), result: browserOpened },
  'browser.go': { args: z.tuple([z.strictObject({ id: z.uuid(), action: browserAction })]), result: done },
  'browser.select': { args: z.tuple([z.strictObject({ id: z.uuid() })]), result: done },
  'browser.close': { args: z.tuple([z.strictObject({ id: z.uuid() })]), result: done },
  'browser.place': { args: z.tuple([browserPlace]), result: done },
  'browser.logins': { args: none, result: z.array(browserLogin).max(maxBrowserLogins) },
  /** Forgets one site's sign-in, or every site's when `site` is null. */
  'browser.forget': { args: z.tuple([z.strictObject({ site: browserSite.nullable() })]), result: done },
  'browser.sites': { args: none, result: z.array(browserSiteRule).max(maxBrowserSites) },
  'browser.setSite': { args: z.tuple([z.strictObject({ site: browserSiteKey, policy: browserSitePolicy.nullable() })]), result: done },
  'browser.accounts': { args: none, result: z.array(browserAccount).max(maxBrowserAccounts) },
  'browser.setAccount': { args: z.tuple([z.strictObject({ site: browserSiteKey,
    account: z.strictObject({ username: browserAccount.shape.username, password: z.string().min(1).max(1000) }).nullable() })]), result: done },
  'browser.resume': { args: z.tuple([z.strictObject({ id: z.uuid() })]), result: done },
  'chat.state': { args: byId, result: chatState },
  'chat.new': { args: none, result: done },
  'chat.cancel': { args: byId, result: done },
  'screen.status': { args: z.tuple([runId]), result: screenView.nullable() },
  'screen.takeover': { args: z.tuple([screenCommand]), result: done },
  'screen.release': { args: z.tuple([screenCommand]), result: done },
  'workflows.list': { args: none, result: z.array(workflow) },
  'workflows.builtin': { args: none, result: templateTopology },
  'workflows.get': { args: z.tuple([editableWorkflowId]), result: workflowRecord },
  'workflows.version': { args: z.tuple([revisionRef]), result: versionedWorkflow },
  'workflows.restore': { args: z.tuple([restoreDraft]), result: versionedWorkflow },
  /** A new draft from a template or a copy; the core gives it a free id and name (S8-11). */
  'workflows.create': { args: z.tuple([createProcess]), result: versionedWorkflow },
  'workflows.remove': { args: z.tuple([removeDraft]), result: removeResult },
  'workflows.saveDraft': { args: z.tuple([saveDraftInput]), result: versionedWorkflow },
  'workflows.retryDeployment': { args: z.tuple([editableWorkflowId]), result: done },
  'workflows.validate': { args: z.tuple([workflowDocument]), result: workflowValidation },
  'workflows.test': { args: z.tuple([workflowTestInput]), result: workflowTestResult },
  'workflows.lastTest': { args: z.tuple([workflowTestTarget]), result: workflowTestReport.nullable() },
  'workflows.cancelTest': { args: z.tuple([z.uuid()]), result: done },
  'workflows.edit': { args: z.tuple([workflowTestTarget]), result: editorResult },
  'workflows.assist': { args: z.tuple([assistantRequest]), result: assistantReply },
  'workflows.requestPublication': { args: z.tuple([publishInput]), result: created },
  'connectors.sample': { args: z.tuple([sourceExample]), result: z.array(z.uuid()).max(100) },
  'rules.sample': { args: none, result: routeResult },
  'rules.list': { args: none, result: z.array(routeRule).max(100) },
  'rules.save': { args: z.tuple([routeRule]), result: routeRule },
  'schedules.list': { args: none, result: z.array(scheduleView) },
  'schedules.preview': { args: z.tuple([scheduleTrigger]), result: scheduleDates },
  'schedules.save': { args: z.tuple([triggerInput]), result: versionedWorkflow },
  'schedules.control': { args: z.tuple([scheduleControl]), result: done },
  'inbox.watchRequests': { args: z.tuple([watchSession]), result: z.array(watchProposalCard) },
  'inbox.decideWatchRequest': { args: z.tuple([watchSession.extend({ input: watchDecision })]), result: watchProposalCard },
  'inbox.watches': { args: z.tuple([watchSession]), result: z.array(watchCard) },
  'inbox.decideWatch': { args: z.tuple([watchSession.extend({ input: watchDecision })]), result: watchCard },
  'watches.list': { args: z.tuple([watchSession]), result: z.array(z.union([observationView, watchView])) },
  // S8-10: an observation of anything the core can read by itself.
  'watches.probe': { args: z.tuple([watchSession.extend({ subject: observationSubject, rule: observationRule.optional() })]), result: observationProbe },
  'watches.observe': { args: z.tuple([watchSession.extend({ input: observationInput })]), result: observationResult },
  'watches.change': { args: z.tuple([watchSession.extend({ id: z.uuid(), patch: observationPatch })]), result: observationResult },
  'watches.check': { args: z.tuple([watchSession.extend({ id: z.uuid() })]), result: observationResult },
  'watches.readings': { args: z.tuple([watchSession.extend({ id: z.uuid() })]), result: z.array(observationReading).max(20) },
  'watches.pick': { args: z.tuple([watchSession.extend({ type: z.enum(['file', 'folder']) })]), result: observationPicked },
  'watches.program': { args: z.tuple([watchSession]), result: observationProgram },
  'watches.tools': { args: z.tuple([watchSession]), result: z.array(observationToolChoice).max(externalLimit) },
  'watches.hits': { args: z.tuple([watchSession]), result: z.array(watchHit) },
  'watches.create': { args: z.tuple([watchSession.extend({ input: watchInput, runId: z.uuid().optional(),message:commRef.optional() })]), result: watchView },
  'watches.update': { args: z.tuple([watchSession.extend({ id: z.uuid(), patch: watchPatch })]), result: watchView },
  'watches.cancel': { args: z.tuple([watchSession.extend(watchRef.shape)]), result: done },
  'repos.list': { args: z.tuple([memorySession]), result: repositoryRegistry },
  'repos.add': { args: z.tuple([repositorySave]), result: repositoryRegistry },
  'repos.update': { args: z.tuple([repositorySave]), result: repositoryRegistry },
  // S7-10: the person's own folders of repositories. A folder comes only from the system window the core opens.
  'repos.folders': { args: z.tuple([memorySession]), result: localFolders },
  'repos.addFolder': { args: z.tuple([memorySession]), result: localFolderAdded },
  'repos.scanFolder': { args: z.tuple([localFolderRef]), result: localFolders },
  // S7-11: `branches` removes Flow's branches of the folder's repositories with it, once the person agreed.
  'repos.removeFolder': { args: z.tuple([localFolderRef.extend({ branches: z.literal(true).optional() })]), result: localFolderAdded },
  'repos.local': { args: z.tuple([localNodeRef]), result: localRepository },
  'repos.branches': { args: z.tuple([localNodeRef]), result: localBranchesResult },
  'repos.perimeter': { args: z.tuple([localNodeRef.extend({ perimeter: z.boolean() })]), result: localBranchesResult },
  // A name Git does not take is an answer the person can act on, not a rejected request. `remote`: the base is a branch of it (S8-12).
  'repos.createBranch': { args: z.tuple([localNodeRef.extend({ name: refName, base: refName, remote: refName.nullable().optional() })]), result: localBranchesResult },
  /** Brings later commits of the base into the branch. `author` signs a merge; without one the person's Git name is taken. */
  'repos.updateBranch': { args: z.tuple([localBranchRef.extend({ author: localAuthor.optional() })]), result: localBranchesResult },
  'repos.removeBranch': { args: z.tuple([localBranchRef]), result: localBranchesResult },
  'repos.tree': { args: z.tuple([localBranchRef.extend({ dir: branchFolder })]), result: branchListing },
  'repos.read': { args: z.tuple([localBranchRef.extend({ path: branchPath })]), result: branchFile },
  'repos.write': { args: z.tuple([localBranchRef.extend({ path: branchPath, text: z.string().max(maxEditedFile), version: fileVersion.nullable() })]), result: branchSave },
  // S8-12: what a commit of the copy would take, and its files by name.
  'repos.branchChanges': { args: z.tuple([localBranchRef]), result: viewAnswer(branchChanges) },
  'repos.branchDiff': { args: z.tuple([localBranchRef.extend({ path: gitPath })]), result: viewAnswer(fileDiff) },
  'repos.branchFind': { args: z.tuple([localBranchRef.extend({ query: z.string().trim().min(1).max(200) })]), result: viewAnswer(foundFiles) },
  'repos.commit': { args: z.tuple([branchCommitInput]), result: localBranchesResult },
  'repos.push': { args: z.tuple([localBranchRef]), result: localBranchesResult },
  // S8-12: a repository of the person's folder as it is, read only. `commit` null: the folder on disk.
  'repos.log': { args: z.tuple([localNodeRef.extend({ skip: z.int().min(0).max(maxCommits), from: localCommitId.optional() })]), result: viewAnswer(commitPage) },
  /** Counting ahead and behind may take long: the list comes without it first. */
  'repos.refs': { args: z.tuple([localNodeRef.extend({ query: z.string().trim().max(200).optional(), counts: z.literal(true).optional() })]), result: viewAnswer(knownBranches) },
  'repos.commitFiles': { args: z.tuple([localNodeRef.extend({ commit: localCommitId })]), result: viewAnswer(commitChanges) },
  'repos.commitDiff': { args: z.tuple([localNodeRef.extend({ commit: localCommitId, path: gitPath })]), result: viewAnswer(fileDiff) },
  'repos.files': { args: z.tuple([localNodeRef.extend({ commit: localCommitId.nullable(), dir: branchFolder })]), result: viewAnswer(repositoryListing) },
  'repos.file': { args: z.tuple([localNodeRef.extend({ commit: localCommitId.nullable(), path: branchPath })]), result: viewAnswer(repositoryFile) },
  'repos.find': { args: z.tuple([localNodeRef.extend({ commit: localCommitId.nullable(), query: z.string().trim().min(1).max(200) })]), result: viewAnswer(foundFiles) },
  'repos.change': { args: z.tuple([localNodeRef.extend({ path: gitPath })]), result: viewAnswer(fileDiff) },
  'repos.stats': { args: z.tuple([localNodeRef]), result: viewAnswer(repositoryStats) },
  'repos.activity': { args: z.tuple([localNodeRef]), result: viewAnswer(repositoryActivity) },
  // S8-12: only the person writes the commands, here; the core runs the saved text and takes none from the window.
  'repos.commands': { args: z.tuple([localNodeRef.extend(repositoryCommands.shape)]), result: localBranchesResult },
  'repos.commandHints': { args: z.tuple([localNodeRef]), result: viewAnswer(commandHints) },
  /** The person's terminals in copies of branches. They outlive the chat; typing, size and closing go by `terminal.*`. */
  'repos.terminals': { args: z.tuple([memorySession]), result: z.array(terminalInfo).max(maxTerminals) },
  'repos.openTerminal': { args: z.tuple([localBranchRef.extend({ size: terminalSize, run: commandKind.optional() })]), result: branchTerminal },
  'repos.attachTerminal': { args: z.tuple([memorySession.extend({ id: z.uuid() })]), result: terminalScreen },
  'repos.ask': { args: z.tuple([chatIdentity.extend({ project: repositoryRef, text: text.max(2000) })]), result: z.strictObject({ threadId: z.uuid() }) },
  'mcp.imports': { args: z.tuple([memorySession]), result: serverImports },
  'mcp.list': { args: z.tuple([memorySession]), result: serverDirectory },
  'mcp.review': { args: z.tuple([serverDecision]), result: serverDirectory },
  'mcp.authenticate': { args: z.tuple([serverAuthentication]), result: serverDirectory },
  // S7-12: who uses each extension, read only; the same in the live and the training build.
  'extensions.usage': { args: z.tuple([memorySession]), result: extensionUsage },
  // Team mode (S5-09). The invite code goes to the core once; the device token never comes back.
  'team.status': { args: none, result: deploymentView },
  'team.enroll': { args: z.tuple([teamEnrollInput]), result: deploymentView },
  'team.mode': { args: z.tuple([deploymentMode]), result: deploymentView },
  'team.forget': { args: none, result: deploymentView },
  /** Relay events for personal workflows through the team core (S5-15). */
  'team.relayEvents': { args: z.tuple([z.boolean()]), result: deploymentView },
  'team.cards': { args: none, result: z.array(teamInboxItem).max(500) },
  'team.decide': { args: z.tuple([teamDecision]), result: teamDecisionResult },
  /** The team server's slots and runs (S5-10); null outside team mode or before the first answer. */
  'team.overview': { args: none, result: teamOverview.nullable() },
  ...commRequests,
};

export const events = {
  'comms.status': z.null(),
  'comms.changed': z.null(),
  'engine.changed': engineStatus,
  'auth.changed': authStatus,
  'computerUse.changed': computerUseStatus,
  'chat.changed': chatState,
  'chat.progress': chatProgress.extend({ generation: z.int().nonnegative() }),
  'terminal.output': terminalOutput,
  'terminal.exit': z.strictObject({ id: z.uuid(), code: z.int().nullable() }),
  'browser.changed': browserState,
  'browser.reviews': done,
  'computer.reviews': done,
  'inbox.pushes': done,
  'config.changed': configReport,
  'settings.accessChanged': z.null(),
  'settings.notice': noticeKind,
  'updates.changed': updatesStatus,
  'settings.changed': z.strictObject({ group: settingsGroup, patch: settingsValues })
    .refine(({ group, patch }) => settingsArgs.safeParse([group, patch]).success),
  'memory.changed': done,
  'tools.changed': done,
  'comments.changed': done,
  'mcp.changed': done,
  'mail.changed': done,
  'activity.changed': done,
  'log.append': logLine,
  'schedules.changed': done,
  'rules.changed': routeRule,
  'workflows.changed': workflow,
  'workflows.testStep': workflowTestStep,
  'runs.changed': runSummary,
  'runs.capacity': done,
  'run.step': z.strictObject({ runId, stepId: runId, status: runStatus }),
  'run.log': logLine.extend({ run: z.uuid() }),
  'inbox.command': commandCard,
  'inbox.publication': publicationCard,
  'inbox.new': inboxItem,
  'inbox.changed': inboxItem,
  'team.changed': deploymentView,
  'team.cards': done,
  'team.runs': done,
  'agent.screen': screenView,
  'connector.status': z.strictObject({ id, status: z.enum(['online', 'offline', 'error']) }),
  'watches.changed': z.strictObject({}),
  'watch.hit': z.strictObject({ watchId: id, expired: z.boolean() }),
};

export type RequestChannel = keyof typeof requests;
export type RequestArgs<C extends RequestChannel> = z.infer<(typeof requests)[C]['args']>;
export type RequestResult<C extends RequestChannel> = z.infer<(typeof requests)[C]['result']>;
export type EventChannel = keyof typeof events;
export type FlowEvents = { [E in EventChannel]: z.infer<(typeof events)[E]> };

// Convert dotted channel names into the nested methods of window.flow.
type Head<S extends string> = S extends `${infer Key}.${string}` ? Key : S;
type Tail<S extends string, K extends string> = S extends `${K}.${infer Rest}` ? Rest : never;
type Method<C extends RequestChannel> = (
  ...args: RequestArgs<C>
) => Promise<RequestResult<C> extends null ? void : RequestResult<C>>;
type Methods<Paths extends string, Prefix extends string = ''> = {
  [K in Head<Paths>]: `${Prefix}${K}` extends RequestChannel
    ? Method<`${Prefix}${K}`>
    : Methods<Tail<Paths, K>, `${Prefix}${K}.`>;
};
export type FlowApi = Methods<RequestChannel> & {
  on<E extends EventChannel>(event: E, callback: (payload: FlowEvents[E]) => void): () => void;
};

export type ChatState = z.infer<typeof chatState>;
export type AuthStatus = z.infer<typeof authStatus>;
export type ConfigReport = z.infer<typeof configReport>;
export type SettingsGroup = z.infer<typeof settingsGroup>;
export type SettingsValues = z.infer<typeof settingsValues>;
export type ImportReport = z.infer<typeof importReport>;
export type ActivityReport = z.infer<typeof activityReport>;
export type LogLine = z.infer<typeof logLine>;
export type LogSource = z.infer<typeof logSource>;
export type LogListFilter = z.infer<typeof logListFilter>;
export type LogQuery = z.infer<typeof logQuery>;
export type InboxItem = z.infer<typeof inboxItem>;
export type InboxFilter = z.infer<typeof inboxFilter>;
