import { join } from 'node:path';
import { correspondence } from './comms.js';
import { mailReviews } from './mail.js';
import { processMemoryStore } from './memory.js';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  digest, executionMode, type ExecutionMode, maxLogRetentionDays, maxProcessSlots, requests, connectorCursor, sourceKind, type SourceKind, settingsDefaults, runsForever, type SettingsGroup, type SettingsValues, type RequestArgs,
} from '@flow/shared';
import { recoveryStore, type AuthorizeRestore } from './backups.js';
import { type BackupPurpose, backup, backupReport, checkDatabasePath, checkDirectory, migrationPlan, openFile, type DatabaseOptions } from './migrate.js';
import { createDeliveryStore, type AuthorizeDelivery } from './delivery.js';
import { createInboxStore } from './inbox.js';
import { commandStore } from './commands.js';
import { toolActions } from './tool-actions.js';
import { browserStore } from './browser.js';
import { computerStore } from './computer.js';
import { browserStepStore } from './browser-steps.js';
import { localFolderStore } from './local-folders.js';
import { localBranchStore } from './local-branches.js';
import { teamPackages } from './packages.js';
import { teamCards } from './team-cards.js';
import { issueCommentStore } from './issue-comments.js';
import { teamSettingsStore } from './team-settings.js';
import { confirmations } from './confirmations.js';
import { serverRecords } from './servers.js';
import { repositoryStore } from './repositories.js';
import { accessStore } from './access.js';
import { companyConnectionStore } from './company-connections.js';
import { toolPermissions } from './permissions.js';
import { publicationStore } from './publications.js';
import { graphHistory } from './graphs.js';
import { conversationStore } from './conversations.js';
import { watchProposals } from './watch-proposals.js';
import { watchInbox } from './watch-inbox.js';
import { watchStore } from './watches.js';
import { scheduleStore } from './schedules.js';
import { routingStore } from './routing.js';
import { activityStore } from './activity.js';
import { logIndex } from './log-index.js';
import { createRunStore } from './runs.js';
export { audiences } from './comm-history.js';
export { type BrowserStepStore } from './browser-steps.js';
export { type LocalFolderRow, type LocalFolderStore } from './local-folders.js';
export { type LocalBranchRow, type LocalBranchStore, type LocalRepositoryRow } from './local-branches.js';
export type { RunAccess } from './overview.js';
export type { MessageRoutes, MessageNotice } from './comm-events.js';
export type { RunOrigin, RunStore, StepReport } from './runs.js';
import { settings } from './schema.js';

const defaults: Partial<Record<SettingsGroup, SettingsValues>> = settingsDefaults;

// The caller must prepare FLOW_HOME before startup. Only the main process owns this handle.
export async function openStorage(home: string, options: DatabaseOptions & {
  mode: ExecutionMode; authorizeDelivery?: AuthorizeDelivery; authorizeRestore?: AuthorizeRestore;
}) {
  const mode = executionMode.parse(options.mode);
  const flowFile = join(home, 'flow.db');
  const runtimeFile = join(home, 'state', 'runtime.db');
  const backupFolder = join(home, 'backups');
  checkDirectory(home);
  checkDirectory(join(home, 'state'));
  checkDirectory(backupFolder);
  const existing = !!checkDatabasePath(flowFile)?.size;
  const flow = openFile(flowFile, options.nativeBinding);
  try {
    const runtime = openFile(runtimeFile, options.nativeBinding);
    let identity;
    let migrating = false;
    try {
      identity = checkDatabasePath(runtimeFile);
      const configPlan = migrationPlan(flow, join(options.migrationsFolder, 'flow'));
      const runtimePlan = migrationPlan(runtime, join(options.migrationsFolder, 'runtime'));
      migrating = configPlan.pending || runtimePlan.pending;
      if (existing && migrating) {
        await backup(flow, backupFolder, true);
        // Runtime migrations rewrite runs, approvals and audit rows: keep a copy too.
        if (runtimePlan.pending && checkDatabasePath(runtimeFile)?.size) await backup(runtime, backupFolder, true, 'runtime-before-migration');
      }
      if (runtimePlan.pending) runtimePlan.apply();
      // S8-11: before any migration or cleanup of this release changes the settings the old approvals were given for.
      if (runtime.prepare("SELECT 1 FROM pragma_table_info('workflow_deployments') WHERE name='rights'").get() &&
          runtime.prepare('SELECT 1 FROM workflow_deployments WHERE rights IS NULL').get()) {
        flow.prepare('ATTACH DATABASE ? AS runtime').run(runtimeFile);
        try { publicationStore(flow, mode).carryRights(); } finally { flow.exec('DETACH DATABASE runtime'); }
      }
      if (configPlan.pending) configPlan.apply();
    } finally {
      runtime.close();
    }
    // Recheck the path after async backup, before SQLite reopens the attached file.
    checkDirectory(home);
    const current = checkDatabasePath(runtimeFile);
    if (!identity || !current || current.ino !== identity.ino || current.dev !== identity.dev) {
      throw new Error('База состояния изменилась во время запуска.');
    }
    // A single SQL transaction rolls both writes back on an error. With two WAL
    // files SQLite cannot guarantee cross-file atomicity after an OS crash.
    flow.prepare('ATTACH DATABASE ? AS runtime').run(runtimeFile);
    // The sole core writer tags new audit rows with its runtime mode. Old
    // migration fixtures may predate the activity projection.
    if (flow.prepare("SELECT 1 FROM runtime.sqlite_master WHERE type='table' AND name='activity_source'").get()) {
      flow.prepare('INSERT OR REPLACE INTO runtime.activity_source(singleton,mode) VALUES(1,?)').run(mode);
    }
    // Profiles from earlier communication builds have a cursor but no reset
    // checkpoint yet. Older migration fixtures may predate both columns.
    // Retry even after 0020 has committed in case startup stopped before this step.
    if (flow.prepare("SELECT 1 FROM pragma_table_info('connectors') WHERE name='comm_seen'").get() &&
        flow.prepare("SELECT 1 FROM pragma_table_info('connector_cursors','runtime') WHERE name='comm_last'").get()) {
      flow.exec(`UPDATE connectors AS c SET comm_seen = (
          SELECT comm_last FROM runtime.connector_cursors WHERE source='comm:'||substr(c.id,6)
          AND length(comm_last)=64 AND comm_last NOT GLOB '*[^0-9a-f]*')
        WHERE c.comm_owner IS NOT NULL AND c.comm_seen IS NULL AND c.id LIKE 'comm-%'`);
    }
    const recovery = recoveryStore(home, flow, options);
    if (existing && !migrating) await recovery.daily();
    const db = drizzle(flow);
    const audit = flow.prepare(
      'INSERT INTO runtime.audit_log (ts, actor, action, target, fields) VALUES (?, ?, ?, ?, ?)',
    );

    function readOverrides(group: SettingsGroup): SettingsValues {
      const row = db.select().from(settings).where(eq(settings.name, group)).get();
      // Clamp previously accepted values on read. IPC still rejects new out-of-range input.
      const raw = row?.value;
      const normalized = group === 'memory' && (raw as Record<string, unknown> | undefined)?.memoryDisableOnExternalContext === false
        ? { ...raw, memoryDisableOnExternalContext: true } :
        group === 'codex' && typeof raw?.slots === 'number' && raw.slots > maxProcessSlots ?
          { ...raw, slots: maxProcessSlots } :
          group === 'data' && typeof raw?.logRetentionDays === 'number' && raw.logRetentionDays > maxLogRetentionDays ?
            { ...raw, logRetentionDays: maxLogRetentionDays } : raw;
      if (group === 'general' && normalized?.language && !['ru', 'system'].includes(normalized.language)) normalized.language = 'ru';
      return row ? requests['settings.set'].args.parse([group, normalized])[1] : {};
    }

    function getSettings(group: SettingsGroup): SettingsValues {
      return structuredClone({ ...defaults[group], ...(group === 'data' && mode !== 'replay' && { runRetentionDays: runsForever }), ...readOverrides(group) });
    }

    function setSettings(...args: RequestArgs<'settings.set'>) {
      const [name, patch] = requests['settings.set'].args.parse(args);
      flow.transaction(() => {
        const updatedAt = Date.now();
        const value = { ...readOverrides(name), ...patch };
        db.insert(settings).values({ name, value, updatedAt })
          .onConflictDoUpdate({ target: settings.name, set: { value, updatedAt } }).run();
        audit.run(updatedAt, 'user', 'settings.changed', name, JSON.stringify(Object.keys(patch)));
      }).immediate();
    }

    function cursor(source: SourceKind) {
      const cursorKey = sourceKind.parse(source) + ':' + mode;
      return {
        read() {
          const value = flow.prepare("SELECT cursor FROM runtime.connector_cursors WHERE source=?").pluck().get(cursorKey);
          return value === undefined ? null : connectorCursor.parse(value);
        },
        save(previous: string | null, current: string) {
          const next = connectorCursor.parse(current);
          const change = previous === null ?
            flow.prepare("INSERT OR IGNORE INTO runtime.connector_cursors(source,cursor,updated_at) VALUES (?,?,?)").run(cursorKey, next, Date.now()) :
            flow.prepare("UPDATE runtime.connector_cursors SET cursor=?,updated_at=?,revision=revision+1 WHERE source=? AND cursor=?")
              .run(next, Date.now(), cursorKey, connectorCursor.parse(previous));
          if (!change.changes) throw new Error('Cursor changed');
        },
        /** S6-17.2: a company connection that now reads another server or other projects starts over. */
        reset() { flow.prepare('DELETE FROM runtime.connector_cursors WHERE source=?').run(cursorKey); },
      };
    }
    const runs = createRunStore(flow, mode);
    const publications = publicationStore(flow, mode);
    const permissions = toolPermissions(flow);
    const inbox = createInboxStore(flow, runs);
    const notices = watchInbox(flow, mode, publications.rights);
    const deliveries = createDeliveryStore(flow, runs, inbox, options.authorizeDelivery);
    return {
      settingsRevision: () => flow.prepare('SELECT name, updated_at FROM settings ORDER BY name').all(),
      applyImport(version: string, operation: () => undefined) {
        flow.transaction(() => {
          const id = digest.parse(version);
          if (operation() !== undefined) throw new Error('Unexpected import operation');
          audit.run(Date.now(), 'user', 'settings.import', 'all', JSON.stringify([id]));
        }).immediate();
      },
      getSettings, setSettings, logs: logIndex(flow), activity: activityStore(flow, mode),
      trackSetting(action: 'settings.export' | 'settings.export.prepared', group: SettingsGroup | 'all') {
        audit.run(Date.now(), 'user', action, group, '[]');
      },
      // S6-14: sign-in and reset of the process CODEX_HOME, and a process's memory switch.
      trackProcessMemory(action: ProcessMemoryAction, target: string) {
        if (!processMemoryActions.includes(action) || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(target)) throw new Error('Invalid audit');
        audit.run(Date.now(), 'user', action, target, '[]');
      },
      toolActions: toolActions(flow, mode),
      browser: browserStore(flow, mode), computer: computerStore(flow, mode),
      browserSteps: browserStepStore(flow, mode),
      folders: localFolderStore(flow),
      branches: localBranchStore(flow, mode),
      packages: (owner: string) => teamPackages(flow, mode, owner),
      issueComments: issueCommentStore(flow, mode), teamCards: teamCards(flow), team: teamSettingsStore(flow),
      servers: (owner: string) => serverRecords(flow, mode, owner),
      confirmations: (owner: string, kind: Parameters<typeof confirmations>[3], context?: string) => confirmations(flow, mode, owner, kind, context),
      comms: (owner: string) => correspondence(flow, mode, owner),
      mail: mailReviews(flow, runs), memory: processMemoryStore(flow, mode), chats: conversationStore(flow, mode),
      watchRequests: watchProposals(flow, mode, () => publications.rights('watch')),
      notices, watches: watchStore(flow, mode, notices.insert),
      schedules: scheduleStore(flow, mode),
      routing: routingStore(flow, mode, publications.rights),
      runs, inbox, deliveries, permissions, repos: repositoryStore(flow), access: accessStore(flow, permissions), publications, commands: commandStore(flow, mode, publications.rights), graphs: graphHistory(flow, mode),
      cursor, sentry: cursor('sentry'),
      companyConnections: companyConnectionStore(flow),

      backup: recovery.daily,
      restoreChoices: recovery.list, prepareRestore: recovery.prepare, verifyCopy: recovery.verifyCopy,
      backups: () => backupReport(backupFolder),
      async snapshot(purpose: BackupPurpose) {
        const path = await recovery.snapshot(purpose);
        audit.run(Date.now(), 'user', 'storage.backup', purpose, '[]');
        return path;
      },
      expiredEvidence(before: number) {
        const ids = flow.prepare<[string, number], string>(`SELECT item.id FROM runtime.runs r
          JOIN runtime.inbox_items item ON item.run_id=r.id
          WHERE r.mode=? AND r.finished_at<? AND json_extract(item.content,'$.kind')='change' AND r.status IN ('completed','interrupted','failed','cancelled')
          AND NOT EXISTS (SELECT 1 FROM runtime.inbox_items i WHERE i.run_id=r.id AND i.status='pending')`)
          .pluck().all(mode, before);
        return ids.flatMap(id => {
          const { runId, content } = inbox.get(id);
          if (content.kind !== 'change') return [];
          return content.verification.screenshots.map(entry => ({ runId, round: content.round, entry }));
        });
      },
      close: () => { flow.close(); },
    };
  } catch (error) {
    flow.close();
    throw error;
  }
}

export type Storage = Awaited<ReturnType<typeof openStorage>>;
export const processMemoryActions = ['memory.processes.login', 'memory.processes.logout', 'memory.processes.reset',
  'memory.process.on', 'memory.process.off'] as const;
export type ProcessMemoryAction = typeof processMemoryActions[number];

export { retainedActivity, type RetainedActivity } from './activity.js';
export { openRelayQueue, type RelayQueue, type AppendResult } from './relay.js';
export { openTeamStore, type TeamStore, type TeamDevice, type TeamPublicationRow, type PublicationStage, type TeamRun, type TeamRunPhase, type TeamRunRow } from './team.js';
export { type TeamInbox } from './team-inbox.js';
export { teamCardDigest, TeamCursorChanged, type TeamCards } from './team-cards.js';
export type { TeamSettingsStore, TeamSettingsAction } from './team-settings.js';
