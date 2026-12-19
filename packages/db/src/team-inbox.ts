import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { teamApprovalContent, teamInboxItem, type TeamApprovalContent, type TeamInboxItem } from '@flow/shared';

type Row = {
  id: string; run_id: string; node_id: string; sequence: number; title: string; status: TeamInboxItem['status'];
  version: number; content: string; created_at: number;
};
const columns = 'c.id, c.run_id, c.node_id, c.sequence, c.title, c.status, c.version, c.content, c.created_at';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

/**
 * The team inbox in team.db. The digest covers the card as the person saw it, exactly like
 * the local inbox, so a decision names the version and the content it was made on.
 */
export function openTeamInbox(db: Database.Database, server: string, now: () => number) {
  const counter = db.prepare<[], { value: string }>(
    `INSERT INTO team_meta (name, value) VALUES ('inbox_sequence', '1')
     ON CONFLICT (name) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) RETURNING value`);
  const insert = db.prepare(`INSERT INTO team_inbox (id, run_id, node_id, sequence, title, status, version, content, created_at, resume_cipher)
    VALUES (@id, @runId, @nodeId, @sequence, @title, 'pending', 1, @content, @createdAt, @cipher)`);
  const byId = db.prepare<[string], Row>(`SELECT ${columns} FROM team_inbox c WHERE c.id = ?`);
  const byStep = db.prepare<[string, string], Row>(`SELECT ${columns} FROM team_inbox c WHERE c.run_id = ? AND c.node_id = ?`);
  // A user sees the cards of the workflows they own (S5-06); sharing comes with the settings of S5-09.
  const page = db.prepare<[string, number, number], Row>(`SELECT ${columns} FROM team_inbox c
    JOIN team_runs r ON r.run_id = c.run_id JOIN team_publications p ON p.workflow_id = r.workflow_id
    WHERE p.owner_user_id = ? AND c.sequence > ? ORDER BY c.sequence LIMIT ?`);
  const owner = db.prepare<[string], { owner_user_id: string; status: string; created_at: number; execution_id: string | null }>(
    `SELECT p.owner_user_id, r.status, r.created_at, r.execution_id FROM team_inbox c
    JOIN team_runs r ON r.run_id = c.run_id JOIN team_publications p ON p.workflow_id = r.workflow_id WHERE c.id = ?`);
  const update = db.prepare<[string, number, string, number]>(
    "UPDATE team_inbox SET status = ?, version = version + 1, sequence = ? WHERE id = ? AND status = 'pending' AND version = ?");
  const audit = db.prepare(`INSERT INTO team_approvals (id, card_id, decision, version, digest, user_id, device_id, ts)
    VALUES (@id, @card, @decision, @version, @digest, @user, @device, @ts)`);
  const unresumed = db.prepare<[], { id: string; resume_cipher: string; run_id: string }>(`SELECT id, resume_cipher, run_id FROM team_inbox
    WHERE status IN ('approved', 'rejected') AND resumed_at IS NULL AND resume_cipher IS NOT NULL ORDER BY sequence`);
  const resumed = db.prepare<[number, string]>('UPDATE team_inbox SET resumed_at = ?, resume_cipher = NULL WHERE id = ? AND resumed_at IS NULL');
  const attempt = db.prepare<[string], { resume_attempts: number }>(
    'UPDATE team_inbox SET resume_attempts = resume_attempts + 1 WHERE id = ? AND resumed_at IS NULL RETURNING resume_attempts');
  // Reading the decision proves n8n resumed the execution, whoever delivered the resume.
  const readDecision = db.prepare<[number, number, string, string]>(`UPDATE team_inbox SET decision_read_at = ?,
    resumed_at = coalesce(resumed_at, ?), resume_cipher = NULL
    WHERE run_id = ? AND node_id = ? AND status IN ('approved', 'rejected') AND decision_read_at IS NULL`);
  const expirable = "status <> 'expired' AND resumed_at IS NULL AND decision_read_at IS NULL";
  const canExpire = db.prepare<[string], 1>(`SELECT 1 FROM team_inbox WHERE id = ? AND ${expirable}`).pluck();
  const expire = db.prepare<[number, string]>(`UPDATE team_inbox SET status = 'expired', version = version + 1, sequence = ?,
    resume_cipher = NULL WHERE id = ? AND ${expirable}`);
  const head = db.prepare<[], { value: string }>("SELECT value FROM team_meta WHERE name = 'inbox_sequence'");

  function card(row: Row): TeamInboxItem {
    const snapshot = { id: row.id, runId: row.run_id, title: row.title, createdAt: new Date(row.created_at).toISOString(),
      version: row.version, status: row.status, content: teamApprovalContent.parse(JSON.parse(row.content)) };
    return teamInboxItem.parse({ ...snapshot, digest: digest(JSON.stringify(snapshot)), location: 'team', server, sequence: row.sequence });
  }
  const next = () => Number(counter.get()!.value);

  return {
    /** The last sequence number handed out; a desktop that reached it has seen every card. */
    head: () => Number(head.get()?.value ?? 0),
    /** One card per approval step of a run; the resume address arrives sealed. */
    create(input: { runId: string; nodeId: string; title: string; content: TeamApprovalContent; resumeCipher: string }) {
      const content = teamApprovalContent.parse(input.content);
      return db.transaction(() => {
        const id = randomUUID();
        insert.run({ id, runId: input.runId, nodeId: input.nodeId, sequence: next(), title: input.title,
          content: JSON.stringify(content), createdAt: now(), cipher: input.resumeCipher });
        return card(byId.get(id)!);
      }).immediate();
    },
    get: (id: string) => { const row = byId.get(id); return row && card(row); },
    forStep: (runId: string, nodeId: string) => { const row = byStep.get(runId, nodeId); return row && card(row); },
    page(user: string, after: number, limit: number) {
      return page.all(user, after, limit).map(card);
    },
    /**
     * Applies one decision of the card's owner, on the version and digest that were shown.
     * Anything else (another user, a stale or repeated version, a changed card, an ended run)
     * changes nothing.
     */
    /** The run behind a card, for its owner only; anyone else learns nothing. */
    access(id: string, user: string) {
      const found = owner.get(id);
      return found && found.owner_user_id === user ? { status: found.status, createdAt: found.created_at, executionId: found.execution_id } : undefined;
    },
    decide(input: { id: string; version: number; digest: string; decision: 'approve' | 'reject'; user: string; device: string; startedAfter: number }) {
      return db.transaction((): { ok: true; card: TeamInboxItem } | { ok: false; reason: 'unknown' | 'stale' } => {
        const row = byId.get(input.id);
        const access = owner.get(input.id);
        if (!row || !access || access.owner_user_id !== input.user) return { ok: false, reason: 'unknown' };
        const shown = card(row);
        if (shown.status !== 'pending' || shown.version !== input.version || shown.digest !== input.digest || access.status !== 'started' ||
            access.created_at <= input.startedAfter)
          return { ok: false, reason: 'stale' };
        if (update.run(input.decision === 'approve' ? 'approved' : 'rejected', next(), input.id, input.version).changes !== 1)
          return { ok: false, reason: 'stale' };
        audit.run({ id: randomUUID(), card: input.id, decision: input.decision, version: input.version, digest: input.digest,
          user: input.user, device: input.device, ts: now() });
        return { ok: true, card: card(byId.get(input.id)!) };
      }).immediate();
    },
    /** Decided cards whose execution was not resumed yet, with the sealed address. */
    unresumed: () => unresumed.all().map(row => ({ id: row.id, runId: row.run_id, cipher: row.resume_cipher })),
    /** After n8n confirmed the resume the address is useless and is dropped. */
    resumed: (id: string) => { resumed.run(now(), id); },
    /** Counts a failed resume; returns the attempts so far. */
    resumeFailed: (id: string) => attempt.get(id)?.resume_attempts ?? 0,
    /**
     * A card whose execution can no longer continue: it ended, it is too old, or n8n never took
     * the resume. The card shows that, and its resume address is dropped. The audit keeps the decision.
     */
    expire(id: string) {
      return db.transaction(() => {
        if (!canExpire.get(id) || expire.run(next(), id).changes !== 1) return undefined;
        return card(byId.get(id)!);
      }).immediate();
    },
    /** The decision step reads the outcome once, after a decision. */
    readDecision(runId: string, nodeId: string) {
      return db.transaction(() => {
        const at = now();
        if (readDecision.run(at, at, runId, nodeId).changes !== 1) return undefined;
        return card(byStep.get(runId, nodeId)!).status as 'approved' | 'rejected';
      }).immediate();
    },
  };
}
export type TeamInbox = ReturnType<typeof openTeamInbox>;
