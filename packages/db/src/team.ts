import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import type Database from 'better-sqlite3';
import { deviceToken, enrollmentCode, graphRevision, versionedWorkflow, type GraphRevision, type VersionedWorkflow } from '@flow/shared';
import { checkDirectory, migrationPlan, openFile, type DatabaseOptions } from './migrate.js';
import { openTeamInbox } from './team-inbox.js';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export type TeamDevice = { id: string; user: { id: string; name: string }; name: string };
export type PublicationStage = 'applying' | 'applied' | 'failed';
export type TeamPublicationRow = {
  version: VersionedWorkflow; card: { id: string; digest: string }; action: 'publish' | 'unpublish';
  stage: PublicationStage; engineId: string | null; deviceId: string; owner: string; applied: GraphRevision | null;
};
export type TeamRun = { runId: string; workflowId: string; revision: number; engineId: string };
export type TeamRunPhase = 'running' | 'waiting' | 'completed' | 'failed' | 'interrupted' | 'cancelled';
/** A run as one user sees it: the workflow's graph names the run and its last agent step. */
export type TeamRunRow = {
  runId: string; workflowId: string; revision: number; phase: TeamRunPhase; createdAt: number; finishedAt: number | null;
  graph: VersionedWorkflow['graph']; node: string | null; host: string | null; card: string | null;
};
const finalPhases = ['completed', 'failed', 'interrupted', 'cancelled'];
type PublicationRow = {
  revision: number; digest: string; card_id: string; card_digest: string; action: 'publish' | 'unpublish';
  graph: string; stage: PublicationStage; engine_id: string | null; device_id: string; owner_user_id: string;
  applied_revision: number | null; applied_digest: string | null;
};

// The team core's own database. Only the team server process opens it (rule 6 per core).
// Codes and device tokens are stored as hashes: the database never holds a usable credential.
export function openTeamStore(file: string, options: DatabaseOptions & { now?: () => number }) {
  const now = options.now ?? Date.now;
  checkDirectory(dirname(file));
  const db: Database.Database = openFile(file, options.nativeBinding);
  try {
    const plan = migrationPlan(db, options.migrationsFolder);
    if (plan.pending) plan.apply();
  } catch (error) {
    db.close();
    throw error;
  }
  db.prepare("INSERT INTO team_meta (name, value) VALUES ('server', ?) ON CONFLICT (name) DO NOTHING").run(randomUUID());
  const server = db.prepare<[], { value: string }>("SELECT value FROM team_meta WHERE name = 'server'").get()!.value;

  const addCode = db.prepare<[string, string, string, number]>(
    'INSERT INTO team_enrollments (code_hash, user_id, user_name, expires_at) VALUES (?, ?, ?, ?)');
  const findCode = db.prepare<[string], { user_id: string; user_name: string; expires_at: number; used_at: number | null }>(
    'SELECT user_id, user_name, expires_at, used_at FROM team_enrollments WHERE code_hash = ?');
  const useCode = db.prepare<[number, string]>('UPDATE team_enrollments SET used_at = ? WHERE code_hash = ? AND used_at IS NULL');
  const addDevice = db.prepare<[string, string, string, string, string, number]>(
    'INSERT INTO team_devices (id, user_id, user_name, name, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  const findDevice = db.prepare<[string], { id: string; user_id: string; user_name: string; name: string }>(
    'SELECT id, user_id, user_name, name FROM team_devices WHERE token_hash = ? AND revoked_at IS NULL');
  const revokeDevice = db.prepare<[number, string]>('UPDATE team_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL');
  const activeDevice = db.prepare<[string], number>('SELECT 1 FROM team_devices WHERE id = ? AND revoked_at IS NULL').pluck();
  const knownUser = db.prepare<[string, string], { user_id: string }>(
    'SELECT user_id FROM team_devices WHERE user_name = ? UNION ALL SELECT user_id FROM team_enrollments WHERE user_name = ? LIMIT 1');
  const listDevices = db.prepare<[], { id: string; user_name: string; name: string; created_at: number; revoked_at: number | null }>(
    'SELECT id, user_name, name, created_at, revoked_at FROM team_devices ORDER BY created_at');
  const dropCodes = db.prepare<[number, string]>('UPDATE team_enrollments SET used_at = ? WHERE user_name = ? AND used_at IS NULL');
  const getPublication = db.prepare<[string], PublicationRow>(
    `SELECT revision, digest, card_id, card_digest, action, graph, stage, engine_id, device_id, owner_user_id, applied_revision, applied_digest
     FROM team_publications WHERE workflow_id = ?`);
  const putPublication = db.prepare(`INSERT INTO team_publications
    (workflow_id, revision, digest, card_id, card_digest, action, graph, stage, engine_id, applied_revision, applied_digest, owner_user_id, device_id, updated_at)
    VALUES (@id, @revision, @digest, @cardId, @cardDigest, @action, @graph, @stage, @engineId, @appliedRevision, @appliedDigest, @owner, @deviceId, @now)
    ON CONFLICT (workflow_id) DO UPDATE SET revision = excluded.revision, digest = excluded.digest, card_id = excluded.card_id,
      card_digest = excluded.card_digest, action = excluded.action, graph = excluded.graph, stage = excluded.stage,
      engine_id = excluded.engine_id, device_id = excluded.device_id, updated_at = excluded.updated_at,
      applied_revision = CASE excluded.stage WHEN 'applied' THEN excluded.applied_revision ELSE team_publications.applied_revision END,
      applied_digest = CASE excluded.stage WHEN 'applied' THEN excluded.applied_digest ELSE team_publications.applied_digest END`);
  const interrupted = db.prepare<[number]>("UPDATE team_publications SET stage = 'failed', updated_at = ? WHERE stage = 'applying'");
  const listPublications = db.prepare<[], { workflow_id: string }>('SELECT workflow_id FROM team_publications ORDER BY workflow_id');
  const addRun = db.prepare<[string, string, number, string, number, string | null]>(
    'INSERT INTO team_runs (run_id, workflow_id, revision, engine_id, created_at, input) VALUES (?, ?, ?, ?, ?, ?)');
  const getRun = db.prepare<[string], { workflow_id: string; revision: number; engine_id: string; execution_id: string | null;
    status: 'started' | 'failed'; phase: TeamRunPhase; created_at: number; input: string | null }>(
    'SELECT workflow_id, revision, engine_id, execution_id, status, phase, created_at, input FROM team_runs WHERE run_id = ?');
  const getTrigger = db.prepare<[string], { run_id: string; execution_id: string | null; status: string | null }>(`SELECT t.run_id, r.execution_id, r.status
    FROM team_triggers t LEFT JOIN team_runs r ON r.run_id = t.run_id WHERE t.key = ?`);
  const putTrigger = db.prepare<[string, string, string, number]>(`INSERT INTO team_triggers (key, workflow_id, run_id, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (key) DO UPDATE SET run_id = excluded.run_id`);
  const pruneTriggers = db.prepare<[number]>('DELETE FROM team_triggers WHERE created_at < ?');
  const dropTriggersOf = db.prepare<[string]>('DELETE FROM team_triggers WHERE workflow_id = ?');
  const appliedAt = db.prepare<[string], number>('SELECT updated_at FROM team_publications WHERE workflow_id = ?').pluck();
  const bindRun = db.prepare<[string, string, string]>(
    "UPDATE team_runs SET execution_id = ? WHERE run_id = ? AND status = 'started' AND (execution_id IS NULL OR execution_id = ?)");
  const failRun = db.prepare<[number, string]>(
    "UPDATE team_runs SET status = 'failed', phase = 'failed', finished_at = coalesce(finished_at, ?) WHERE run_id = ?");
  // Only an open run changes phase; a final phase is never reopened.
  const setPhase = db.prepare<{ id: string; phase: TeamRunPhase; at: number; final: number }>(`UPDATE team_runs
    SET phase = @phase, checked_at = @at, finished_at = CASE WHEN @final = 1 THEN @at ELSE NULL END
    WHERE run_id = @id AND phase IN ('running', 'waiting')`);
  const dueRuns = db.prepare<[number, number], { run_id: string; execution_id: string; created_at: number }>(`SELECT run_id, execution_id, created_at
    FROM team_runs WHERE phase IN ('running', 'waiting') AND execution_id IS NOT NULL AND (checked_at IS NULL OR checked_at < ?)
    ORDER BY coalesce(checked_at, 0), created_at LIMIT ?`);
  const ownRuns = db.prepare<[string, number], { run_id: string; workflow_id: string; revision: number; phase: TeamRunPhase;
    created_at: number; finished_at: number | null; graph: string; node: string | null; host: string | null; card: string | null }>(`
    SELECT r.run_id, r.workflow_id, r.revision, r.phase, r.created_at, r.finished_at, p.graph,
      (SELECT s.node_id FROM team_run_steps s WHERE s.run_id = r.run_id ORDER BY s.updated_at DESC LIMIT 1) AS node,
      (SELECT s.host FROM team_run_steps s WHERE s.run_id = r.run_id AND s.host IS NOT NULL ORDER BY s.updated_at DESC LIMIT 1) AS host,
      (SELECT i.id FROM team_inbox i WHERE i.run_id = r.run_id AND i.status = 'pending' LIMIT 1) AS card
    FROM team_runs r JOIN team_publications p ON p.workflow_id = r.workflow_id
    WHERE p.owner_user_id = ? ORDER BY r.created_at DESC, r.run_id LIMIT ?`);
  const ownTotals = db.prepare<[string, number], { phase: TeamRunPhase; count: number }>(`SELECT r.phase, count(*) AS count
    FROM team_runs r JOIN team_publications p ON p.workflow_id = r.workflow_id
    WHERE p.owner_user_id = ? AND (r.created_at >= ? OR r.phase IN ('running', 'waiting')) GROUP BY r.phase`);
  const touchRun = db.prepare<[number, string]>("UPDATE team_runs SET checked_at = ? WHERE run_id = ? AND phase IN ('running', 'waiting')");
  // A run the dispatcher never bound (a crash between the record and the webhook answer) can never start.
  const abandonRuns = db.prepare<[number, number]>(`UPDATE team_runs SET status = 'failed', phase = 'failed', finished_at = ?
    WHERE status = 'started' AND execution_id IS NULL AND created_at < ?`);
  const runningCount = db.prepare<[], number>("SELECT count(*) FROM team_runs WHERE phase = 'running'").pluck();
  const pruneRuns = db.prepare<[number]>('DELETE FROM team_runs WHERE created_at < ?');
  const openRunsOf = db.prepare<[string], number>("SELECT count(*) FROM team_runs WHERE workflow_id = ? AND phase IN ('running', 'waiting')").pluck();
  const dropRunsOf = db.prepare<[string]>('DELETE FROM team_runs WHERE workflow_id = ?');
  const dropPublication = db.prepare<[string]>('DELETE FROM team_publications WHERE workflow_id = ?');
  const userName = db.prepare<[string, string], string>(
    'SELECT user_name FROM team_devices WHERE user_id = ? UNION ALL SELECT user_name FROM team_enrollments WHERE user_id = ? LIMIT 1').pluck();
  const claimStep = db.prepare<[string, string, number]>(`INSERT INTO team_run_steps (run_id, node_id, state, updated_at) VALUES (?, ?, 'running', ?)
    ON CONFLICT (run_id, node_id) DO UPDATE SET state = 'running', updated_at = excluded.updated_at WHERE team_run_steps.state = 'failed'`);
  const finishStep = db.prepare<[string, string | null, string | null, number, string, string]>(
    "UPDATE team_run_steps SET state = ?, report = ?, host = coalesce(?, host), updated_at = ? WHERE run_id = ? AND node_id = ? AND state = 'running'");
  const stepRow = db.prepare<[string, string], { state: 'running' | 'done' | 'failed'; report: string | null }>(
    'SELECT state, report FROM team_run_steps WHERE run_id = ? AND node_id = ?');
  const resetSteps = db.prepare<[number]>("UPDATE team_run_steps SET state = 'failed', updated_at = ? WHERE state = 'running'");
  // A run whose thread was lost in a core crash, or that waited past its age, can never go on.
  const interruptLost = db.prepare<{ at: number }>(`UPDATE team_runs SET phase = 'interrupted', checked_at = @at, finished_at = @at
    WHERE phase IN ('running', 'waiting') AND run_id IN (SELECT run_id FROM team_run_steps WHERE state = 'running')`);
  const interruptAged = db.prepare<{ at: number; before: number }>(`UPDATE team_runs SET phase = 'interrupted', checked_at = @at, finished_at = @at
    WHERE phase IN ('running', 'waiting') AND created_at < @before`);

  function row(id: string): TeamPublicationRow | undefined {
    const found = getPublication.get(id);
    if (!found) return undefined;
    const version = versionedWorkflow.parse({ revision: found.revision, digest: found.digest, graph: JSON.parse(found.graph) });
    return { version, card: { id: found.card_id, digest: found.card_digest }, action: found.action, stage: found.stage,
      engineId: found.engine_id, deviceId: found.device_id, owner: found.owner_user_id,
      applied: found.applied_revision === null ? null : graphRevision.parse({ revision: found.applied_revision, digest: found.applied_digest }) };
  }

  return {
    server,
    /** The same name always maps to the same user, so ownership survives a new device. */
    userId: (name: string) => knownUser.get(name, name)?.user_id ?? randomUUID(),
    devices: () => listDevices.all().map(item => ({ id: item.id, user: item.user_name, name: item.name,
      createdAt: new Date(item.created_at).toISOString(), revoked: item.revoked_at !== null })),
    /** Withdraws every unused code of a user. */
    revokeCodes: (name: string) => dropCodes.run(now(), name).changes,
    /** Issues a one-time code for a user; only its hash is kept. */
    issueCode(user: { id: string; name: string }, hours: number) {
      const groups = Array.from({ length: 4 }, () => Array.from({ length: 4 }, () => alphabet[randomInt(alphabet.length)]).join(''));
      const code = enrollmentCode.parse(groups.join('-'));
      addCode.run(sha(code), user.id, user.name, now() + hours * 3_600_000);
      return code;
    },
    /** Exchanges a valid unused code for a new device token, once. */
    enroll(code: string, name: string): { device: TeamDevice; token: string } | undefined {
      const hash = sha(enrollmentCode.parse(code));
      return db.transaction(() => {
        const found = findCode.get(hash);
        if (!found || found.used_at !== null || found.expires_at <= now()) return undefined;
        if (useCode.run(now(), hash).changes !== 1) return undefined;
        const token = deviceToken.parse('flt_' + randomBytes(32).toString('base64url'));
        const id = randomUUID();
        addDevice.run(id, found.user_id, found.user_name, name, sha(token), now());
        return { device: { id, user: { id: found.user_id, name: found.user_name }, name }, token };
      }).immediate();
    },
    device(token: string): TeamDevice | undefined {
      if (!deviceToken.safeParse(token).success) return undefined;
      const found = findDevice.get(sha(token));
      return found && { id: found.id, user: { id: found.user_id, name: found.user_name }, name: found.name };
    },
    revoke: (id: string) => revokeDevice.run(now(), id).changes === 1,
    /** Whether a device is still allowed in: checked again after any wait. */
    deviceActive: (id: string) => activeDevice.get(id) === 1,
    publication: row,
    /** The name an administrator gave a user. */
    userName: (id: string) => userName.get(id, id),
    /**
     * Frees a workflow id for anyone to publish again (S5-14), with its runs and cards. Refused
     * while a run of it is open; the caller deactivates its copies in n8n first.
     */
    releasePublication: (id: string): 'released' | 'busy' | 'unknown' => db.transaction(() => {
      if (!row(id)) return 'unknown' as const;
      if (openRunsOf.get(id)! > 0) return 'busy' as const;
      dropRunsOf.run(id);
      dropTriggersOf.run(id);
      dropPublication.run(id);
      return 'released' as const;
    }).immediate(),
    publications: () => listPublications.all().map(item => item.workflow_id),
    /** The owner is fixed by the first publication; later rows keep it (ON CONFLICT leaves the column alone). */
    savePublication(input: Omit<TeamPublicationRow, 'applied'>) {
      const version = versionedWorkflow.parse(input.version);
      putPublication.run({
        id: version.graph.id, revision: version.revision, digest: version.digest, cardId: input.card.id, cardDigest: input.card.digest,
        action: input.action, graph: JSON.stringify(version.graph), stage: input.stage, engineId: input.engineId,
        appliedRevision: input.stage === 'applied' ? version.revision : null,
        appliedDigest: input.stage === 'applied' ? version.digest : null,
        owner: input.owner, deviceId: input.deviceId, now: now(),
      });
    },
    /** The last copy applied to n8n, whatever happened to later attempts. */
    current: (id: string): GraphRevision | null => row(id)?.applied ?? null,
    /** A run the core dispatched into the applied copy of a workflow. */
    addRun(input: TeamRun & { input?: string }) {
      addRun.run(input.runId, input.workflowId, input.revision, input.engineId, now(), input.input ?? null);
    },
    run(runId: string): TeamRun & { executionId: string | null; status: 'started' | 'failed'; phase: TeamRunPhase; createdAt: number;
      input: string | null } | undefined {
      const found = getRun.get(runId);
      return found && { runId, workflowId: found.workflow_id, revision: found.revision, engineId: found.engine_id,
        executionId: found.execution_id, status: found.status, phase: found.phase, createdAt: found.created_at, input: found.input };
    },
    /** A run whose start failed can never be bound to an execution. */
    failRun: (runId: string) => { failRun.run(now(), runId); },
    /** Open runs whose execution n8n should be asked about, least recently checked first. */
    dueRuns: (checkedBefore: number, limit: number) => dueRuns.all(checkedBefore, limit)
      .map(row => ({ runId: row.run_id, executionId: row.execution_id, createdAt: row.created_at })),
    /** Marks an open run as checked without a new phase, so it does not hold up the others. */
    touchRun: (runId: string) => { touchRun.run(now(), runId); },
    /** Fails runs still unbound after a while; returns how many. */
    abandonRuns: (olderThanMs: number) => abandonRuns.run(now(), now() - olderThanMs).changes,
    /** Records what n8n reports; a run that already ended keeps its outcome. */
    setPhase: (runId: string, phase: TeamRunPhase) =>
      setPhase.run({ id: runId, phase, at: now(), final: Number(finalPhases.includes(phase)) }).changes === 1,
    /** The latest runs of the workflows a user published, newest first. */
    runsOf(userId: string, limit: number): TeamRunRow[] {
      const graphs = new Map<string, VersionedWorkflow['graph']>();
      // The graph of the current publication names the run; a damaged one hides only its own runs.
      return ownRuns.all(userId, limit).flatMap(row => {
        let graph = graphs.get(row.workflow_id);
        if (!graph) {
          try { graph = versionedWorkflow.shape.graph.parse(JSON.parse(row.graph)); } catch { return []; }
          graphs.set(row.workflow_id, graph);
        }
        return [{ runId: row.run_id, workflowId: row.workflow_id, revision: row.revision, phase: row.phase, createdAt: row.created_at,
          finishedAt: row.finished_at, graph, node: row.node, host: row.host, card: row.card }];
      });
    },
    /** Runs per phase since a moment, open runs always included. */
    totalsOf(userId: string, since: number) {
      const totals: Record<TeamRunPhase, number> = { running: 0, waiting: 0, completed: 0, failed: 0, interrupted: 0, cancelled: 0 };
      for (const row of ownTotals.all(userId, since)) totals[row.phase] = row.count;
      return totals;
    },
    /** Executions that hold an n8n worker slot right now, across all users. */
    running: () => runningCount.get()!,
    /** Forgets runs older than the engine keeps executions; their steps and triggers go with them. */
    pruneRuns: (olderThanMs: number) => { pruneTriggers.run(now() - olderThanMs); return pruneRuns.run(now() - olderThanMs).changes; },
    /**
     * Whether a trigger (a relay event or a schedule slot for one workflow) already started a run
     * (S5-15). A run that was never recorded, or failed before n8n gave it an execution, does not
     * count: it never ran. (At start the core fails every unbound run, so none is left half-way.)
     */
    triggered(key: string) {
      const found = getTrigger.get(key);
      return !!found && (found.execution_id !== null || found.status === 'started');
    },
    recordTrigger: (key: string, workflowId: string, runId: string) => { putTrigger.run(key, workflowId, runId, now()); },
    /** When the current copy of a workflow was last written; a schedule never fires before it. */
    appliedAt: (workflowId: string) => appliedAt.get(workflowId),
    /** Claims a step for one thread; a step that failed may run again, a running or finished one may not. */
    claimStep: (runId: string, nodeId: string) => claimStep.run(runId, nodeId, now()).changes === 1,
    finishStep: (runId: string, nodeId: string, state: 'done' | 'failed', report?: string, host?: string) => {
      finishStep.run(state, state === 'done' ? report ?? null : null, host ?? null, now(), runId, nodeId);
    },
    step: (runId: string, nodeId: string) => stepRow.get(runId, nodeId),
    inbox: openTeamInbox(db, server, now),
    /** The first execution that reports for a run owns it; any other is refused. */
    bindRun: (runId: string, executionId: string) => bindRun.run(executionId, runId, executionId).changes === 1,
    /** After a crash an attempt in progress is unknown: mark it failed so it can be retried. */
    recover: () => interrupted.run(now()).changes,
    /**
     * After a crash a running step has no thread any more: its run is interrupted (the worker's
     * request to the core failed with it), and the step may be claimed again. Returns the steps.
     */
    recoverSteps: () => db.transaction(() => { interruptLost.run({ at: now() }); return resetSteps.run(now()).changes; }).immediate(),
    /** Interrupts open runs created before a moment: past the age limit their cards expire. Returns how many. */
    interruptAged: (createdBefore: number) => interruptAged.run({ at: now(), before: createdBefore }).changes,
    close() { db.close(); },
  };
}
export type TeamStore = ReturnType<typeof openTeamStore>;
