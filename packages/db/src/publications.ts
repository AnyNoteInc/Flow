import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  mailSource, publicationCard, publicationContent, publicationDecision, publicationSnapshot, runId, toolRole, workflowDocument,
  type ExecutionMode, type PublicationCard, type PublicationContent, type PublicationDecision, type ToolRole, type WorkflowDocument,
} from '@flow/shared';

type Phase = 'approved' | 'written' | 'imported' | 'activating' | 'confirmed' | 'applied' | 'blocked';
type Row = { id: string; status: string; content: string; version: number; createdAt: number; workflow: string };
/** The access settings a version of a process uses (S8-11). `agents` of a repository: only those the version has. */
export interface AccessSettings {
  mode: ExecutionMode;
  policies: { scope: string; target: string; policy: string }[];
  schedules: unknown[];
  repos: { id: string; remote: string; default_branch: string; perimeter: number; enabled: number; agents: string[] }[];
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const select = `SELECT id,status,content,created_at AS createdAt,version,workflow_id AS workflow
  FROM runtime.inbox_items WHERE mode=? AND run_id IS NULL AND workflow_id IS NOT NULL`;
function parse({ id, status, content, createdAt, version, workflow }: Row) {
  const snapshot = publicationSnapshot.parse({ id, status, content: JSON.parse(content), version,
    createdAt: new Date(createdAt).toISOString() });
  if (snapshot.content.workflowId !== workflow) throw new Error('Inconsistent workflow');
  return publicationCard.parse({ ...snapshot, digest: hash(JSON.stringify(snapshot)) });
}

/** Whose tools a process can call. One that reads letters calls none, and a browser step works as an analyst. */
function graphRoles(graph: WorkflowDocument): ToolRole[] {
  return mailSource(graph) ? [] : graph.nodes.flatMap(node => node.type === 'agent' ? [node.parameters.role] : node.type === 'browser' ? ['analyst'] : []);
}

export function publicationStore(db: Database.Database, mode: ExecutionMode) {
  function get(id: string) {
    const row = db.prepare<[string, string], Row>(select + ' AND id=?').get(mode, runId.parse(id));
    if (!row) throw new Error('Unknown publication');
    return parse(row);
  }
  function list(pendingOnly = false) {
    return db.prepare<[string], Row>(select + (pendingOnly ? " AND status='pending'" : '') +
      " ORDER BY (status='pending') DESC,rowid DESC" + (pendingOnly ? '' : ' LIMIT 150')).all(mode).map(parse);
  }
  function bindings(workflow: string) {
    return hash(JSON.stringify({
      routes: db.prepare("SELECT definition FROM rules WHERE json_extract(definition,'$.workflowId')=? ORDER BY id").all(workflow),
      plans: db.prepare(`SELECT activation,graph_revision,graph_digest,cron,time_zone,catch_up,enabled,control
        FROM schedules WHERE workflow_id=? AND mode=? ORDER BY id`).all(workflow, mode),
    }));
  }
  /**
   * The settings a version of a process uses. A change of any other setting does not touch what the person approved
   * (S8-11), and every call checks its own permission again. A site allowed in the browser, a source and Computer Use
   * are switches that act at once, so they are no part of it. Without a version (a tool request, an observation)
   * nothing is known to be unused, and every role counts.
   */
  function settings(workflow: string, revision?: number): AccessSettings {
    const document = revision === undefined ? undefined : db.prepare<[string, string, number], string>(
      'SELECT document FROM runtime.workflow_changes WHERE mode=? AND workflow_id=? AND revision=?').pluck().get(mode, workflow, revision);
    const graph = document === undefined ? undefined : workflowDocument.parse(JSON.parse(document));
    const roles = graph ? graphRoles(graph) : toolRole.options;
    // S8-06: only a step that names servers reaches any. In the training build the profile of a role may bring one of its own.
    const served = graph && mode !== 'replay' ? roles.filter(role => graph.nodes.some(node => node.type === 'agent' && node.parameters.role === role && node.parameters.servers)) : roles;
    const uses = (scope: string) => scope.startsWith('peer:') ? served.length > 0 && scope.endsWith(':domain') || served.some(role => scope.endsWith(':' + role)) : roles.some(role => scope === role);
    return {
      mode, policies: db.prepare<[], AccessSettings['policies'][number]>('SELECT scope,target,policy FROM permissions ORDER BY scope,target').all()
        .filter(row => uses(row.scope)),
      schedules: db.prepare('SELECT id,cron,time_zone,enabled FROM schedules WHERE workflow_id=? AND activation IS NULL ORDER BY id').all(workflow),
      repos: db.prepare<[string], Omit<AccessSettings['repos'][number], 'agents'> & { agents: string | null }>(`SELECT id,remote,default_branch,perimeter,enabled,
        json_extract(details,'$.agents') AS agents FROM repos WHERE details IS NOT NULL
        AND EXISTS (SELECT 1 FROM json_each(details,'$.workflows') WHERE value=?) ORDER BY id`).all(workflow)
        .map(repo => ({ ...repo, agents: (JSON.parse(repo.agents ?? '[]') as string[]).filter(role => roles.some(item => item === role)).sort() })),
    };
  }
  const rights = (workflow: string, revision?: number) => hash(JSON.stringify(settings(workflow, revision)));
  /** The rule of the releases before S8-11: any change of access settings anywhere. */
  function formerRights(workflow: string) {
    return hash(JSON.stringify({
      mode, epoch: db.prepare('SELECT epoch FROM access_revision WHERE id=1').pluck().get(),
      policies: db.prepare('SELECT scope,target,policy FROM permissions ORDER BY scope,target').all(),
      schedules: db.prepare('SELECT id,cron,time_zone,enabled FROM schedules WHERE workflow_id=? AND activation IS NULL ORDER BY id').all(workflow),
      connections: db.prepare('SELECT id,kind,secret_ref FROM connectors WHERE comm_owner IS NULL ORDER BY id').all(),
      repos: db.prepare('SELECT id,remote,default_branch,perimeter FROM repos ORDER BY id').all(),
    }));
  }
  /**
   * Approvals of an earlier release go over to the new rule, each at most once and only while nothing has changed
   * since the person approved it. Must run before anything of this release writes access settings.
   */
  function carryRights() {
    db.transaction(() => {
      for (const id of db.prepare<[string], string>(`SELECT d.item_id FROM runtime.workflow_deployments d
        JOIN runtime.inbox_items i ON i.id=d.item_id WHERE i.mode=? AND d.rights IS NULL`).pluck().all(mode)) {
        let kept = '';
        try {
          const card = get(id), { workflowId, version } = card.content;
          if (card.content.rights === formerRights(workflowId)) {
            kept = JSON.stringify(settings(workflowId, version.revision));
            audit('system', 'carried', card);
          }
        } catch { /* An old card this release cannot read asks for a new approval. */ }
        db.prepare('UPDATE runtime.workflow_deployments SET rights=? WHERE item_id=?').run(kept, id);
      }
    }).immediate();
  }
  function audit(actor: string, action: string, card: PublicationCard) {
    db.prepare('INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,?,?,?)')
      .run(Date.now(), actor, 'publication.' + action, card.id,
        JSON.stringify([card.content.workflowId, card.content.action, card.content.version.revision, card.digest]));
  }
  function expire(id: string) {
    const item = get(id);
    if (item.status !== 'pending') return item;
    db.prepare("UPDATE runtime.inbox_items SET status='expired',version=version+1 WHERE id=? AND status='pending'").run(id);
    audit('system', 'expired', item);
    return get(id);
  }
  function create(value: PublicationContent) {
    const content = publicationContent.parse(value);
    return db.transaction(() => {
      if (content.rights !== rights(content.workflowId, content.version.revision)) throw new Error('Permissions changed');
      const current = db.prepare<[string, string], Row>(select + " AND workflow_id=? AND status='pending'").get(mode, content.workflowId);
      if (current) {
        const existing = parse(current);
        if (JSON.stringify(existing.content) === JSON.stringify(content)) return existing;
        expire(current.id);
      }
      const id = randomUUID();
      db.prepare(`INSERT INTO runtime.inbox_items (id,mode,workflow_id,title,status,created_at,content)
        VALUES (?,?,?,?,'pending',?,?)`).run(id, mode, content.workflowId, content.name, Date.now(), JSON.stringify(content));
      const item = get(id);
      audit(content.requester.by, 'requested', item);
      return item;
    }).immediate();
  }
  function decide(value: PublicationDecision, current: PublicationContent | null) {
    const command = publicationDecision.parse(value);
    return db.transaction(() => {
      const card = get(command.id);
      if (card.status !== 'pending' || command.version !== card.version || command.digest !== card.digest)
        throw new Error('Invalid publication receipt');
      if (!current || card.content.rights !== rights(card.content.workflowId, card.content.version.revision) ||
          JSON.stringify(publicationContent.parse(current)) !== JSON.stringify(card.content)) return expire(card.id);
      const { digest, ...snapshot } = card;
      const updated = db.prepare(`UPDATE runtime.inbox_items SET status=?,version=version+1
        WHERE id=? AND mode=? AND version=? AND status='pending'`)
        .run(command.decision === 'approve' ? 'approved' : 'rejected', card.id, mode, card.version);
      if (updated.changes !== 1) throw new Error('Already decided');
      db.prepare(`INSERT INTO runtime.approvals(id,item_id,decision,ts,actor,snapshot,digest,version)
        VALUES (?,?,?,?,'user',?,?,?)`).run(randomUUID(), card.id, command.decision, Date.now(), JSON.stringify(snapshot), digest, card.version);
      if (command.decision === 'approve') {
        db.prepare("INSERT INTO runtime.workflow_deployments(item_id,stage,updated_at,rights) VALUES(?,'approved',?,?)")
          .run(card.id, Date.now(), JSON.stringify(settings(card.content.workflowId, card.content.version.revision)));
      }
      audit('user', command.decision, card);
      return get(card.id);
    }).immediate();
  }
  function approved(id: string) {
    const card = get(id);
    if (card.status !== 'approved') throw new Error('Decision required');
    const receipt = db.prepare<[string, number], { snapshot: string; digest: string }>(
      "SELECT snapshot,digest FROM runtime.approvals WHERE item_id=? AND actor='user' AND decision='approve' AND version=?")
      .get(card.id, card.version - 1);
    const original = publicationSnapshot.parse({ id: card.id, content: card.content, createdAt: card.createdAt,
      status: 'pending', version: card.version - 1 });
    if (!receipt || receipt.snapshot !== JSON.stringify(original) || hash(receipt.snapshot) !== receipt.digest)
      throw new Error('Unverified publication receipt');
    return card;
  }
  function latest(workflow: string) {
    const row = db.prepare<[string, string], { id: string; stage: Phase; rights: string | null }>(
      "SELECT i.id,coalesce(d.stage,'approved') AS stage,d.rights FROM runtime.inbox_items i " +
      "JOIN runtime.approvals a ON a.item_id=i.id LEFT JOIN runtime.workflow_deployments d ON d.item_id=i.id " +
      "WHERE i.mode=? AND i.workflow_id=? AND i.run_id IS NULL AND i.status='approved' AND a.decision='approve' " +
      "ORDER BY a.rowid DESC LIMIT 1").get(mode, workflow);
    if (!row) return null;
    const card = approved(row.id);
    // The row keeps the settings themselves, so that a new question can name what changed. Empty: the approval is void.
    return { card, stage: row.stage, rights: row.rights === null ? card.content.rights : row.rights && hash(row.rights),
      settings: row.rights?.startsWith('{') ? JSON.parse(row.rights) as AccessSettings : null };
  }
  function checkpoint(itemId: string, stage: Phase, engineId?: string) {
    return db.transaction(() => {
      const card = approved(itemId);
      const current = latest(card.content.workflowId);
      if (current?.card.id !== itemId || current.stage === 'blocked' || (current.stage === 'applied' && stage !== 'applied'))
        throw new Error('Obsolete deployment');
      // Preserve the first activation instant even when the disposable engine
      // is rebuilt. Its durable timestamp also covers a crash before schedule sync.
      const used = JSON.stringify(settings(card.content.workflowId, card.content.version.revision));
      const at = db.prepare<[string, string, string | null, number, string], number>(`INSERT INTO runtime.workflow_deployments
        (item_id,stage,engine_id,updated_at,rights) VALUES(?,?,?,?,?)
        ON CONFLICT(item_id) DO UPDATE SET stage=excluded.stage,engine_id=excluded.engine_id,
        updated_at=CASE WHEN workflow_deployments.stage='applied' AND excluded.stage='applied'
          THEN workflow_deployments.updated_at ELSE excluded.updated_at END RETURNING updated_at`).pluck()
        .get(itemId, stage, engineId ?? null, Date.now(), hash(used) === card.content.rights ? used : '');
      if (at === undefined) throw new Error('Missing checkpoint');
      audit('system', stage, card);
      return at;
    }).immediate();
  }
  function workflows() {
    // A removed draft (S8-11) leaves its decisions in the history of the Inbox and nothing to deploy.
    return db.prepare<[string], string>("SELECT DISTINCT workflow_id FROM runtime.inbox_items i WHERE mode=? " +
      "AND workflow_id IS NOT NULL AND run_id IS NULL AND status='approved' AND EXISTS (SELECT 1 FROM runtime.workflow_changes c " +
      "WHERE c.mode=i.mode AND c.workflow_id=i.workflow_id)").pluck().all(mode);
  }
  return { get, list, rights, settings, carryRights, bindings, create, decide, approved, latest, checkpoint, workflows, expire: (id: string) => db.transaction(expire).immediate(id) };
}
