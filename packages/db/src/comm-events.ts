import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { commPost, messageBinding, runId, type CommPost, type ExecutionMode, type MessageBinding } from '@flow/shared';

export type MessageRoutes = (post: CommPost) => readonly MessageBinding[];
export interface MessageNotice {
  id: string; thread: string; sequence: number; receivedAt: number; revision: number; post: CommPost;
}
type Row = Omit<MessageNotice,'post'> & { content:string; version:number; actual:number };
const from = ` FROM runtime.comm_incoming i JOIN runtime.threads t ON t.id=i.thread_id
  JOIN runtime.messages m ON m.id=i.message_id AND m.thread_id=t.id AND m.role='incoming' `;
const ownerFilter = ' WHERE t.owner=? AND t.mode=? AND t.comm_key IS NOT NULL ';

// The post lives only in messages. The event and each independent destination
// share opaque IDs. No account, subject, address or excerpt enters a run.
export function messageEvents(db: Database.Database,owner:string,mode:ExecutionMode) {
  function capture(thread:string,message:string,post:CommPost,now:number,revision:number,select?:MessageRoutes) {
    const id = randomUUID();
    db.prepare(`INSERT INTO runtime.comm_incoming(id,thread_id,message_id,revision,at,access_revision)
      VALUES(?,?,?,?,?,?)`).run(id,thread,message,post.revision,now,revision);
    const source = post.target.channel;
    const key = 'message.' + id;
    const data = { source,key,eventType:'message',externalId:id,time:new Date(post.at).toISOString() };
    db.prepare(`INSERT INTO runtime.events(id,source,dedup_key,payload,mode,occurred_at,external_id,event_type,observed)
      VALUES(?,?,?,?,?,?,?,'message',1)`).run(id,source,key,JSON.stringify(data),mode,post.at,id);
    const seen = new Set<string>();
    for (const raw of select?.(post) ?? []) {
      const binding = messageBinding.parse(raw);
      if (binding.trigger.source !== source || binding.trigger.connection !== post.target.connection || seen.has(binding.workflowId)) continue;
      db.prepare(`INSERT INTO runtime.event_destinations(event_id,workflow_id,dedup_key,occurred_at,run_id,card_id,rights,action)
        VALUES(?,?,?,?,?,?,?,?)`).run(id,binding.workflowId,key,post.at,randomUUID(),randomUUID(),binding.rights,JSON.stringify(binding));
      seen.add(binding.workflowId);
    }
  }
  function read(id:string): MessageNotice | undefined {
    const row = db.prepare<[string,string,string],Row>(`SELECT i.id,i.thread_id AS thread,i.rowid AS sequence,
      i.at AS receivedAt,i.access_revision AS revision,i.revision AS version,m.comm_revision AS actual,m.content` +
      from + ownerFilter + 'AND i.id=?').get(owner,mode,runId.parse(id));
    if (!row || row.actual !== row.version) return;
    const post = commPost.parse(JSON.parse(row.content));
    if (post.self || post.revision !== row.version || post.kind === 'deleted') return;
    return { id,thread:row.thread,sequence:row.sequence,receivedAt:row.receivedAt,revision:row.revision,post };
  }
  function destinations(run?:string) {
    const rows = db.prepare<[string,string,string|null,string|null],{id:string;run:string;action:string;workflow:string;rights:string}>(
      'SELECT i.id,d.run_id AS run,d.action,d.workflow_id AS workflow,d.rights' + from +
      'JOIN runtime.event_destinations d ON d.event_id=i.id' + ownerFilter +
      'AND ((? IS NULL AND d.delivered=0) OR d.run_id=?) ORDER BY d.rowid')
      .all(owner,mode,run ?? null,run ?? null);
    return rows.map(row=>{
      const binding = messageBinding.parse(JSON.parse(row.action));
      if (binding.workflowId !== row.workflow || binding.rights !== row.rights) throw new Error('Changed destination');
      return { id:runId.parse(row.id),run:runId.parse(row.run),binding };
    });
  }
  function notices(after?:number,thread?:string) {
    return db.prepare('SELECT i.id' + from + ownerFilter +
      'AND ((? IS NULL AND i.processed=0) OR i.rowid>?) AND (? IS NULL OR t.id=?) ORDER BY i.rowid')
      .pluck().all(owner,mode,after ?? null,after ?? null,thread ?? null,thread ?? null).map(row=>runId.parse(row));
  }
  function observed(id:string) {
    db.prepare(`UPDATE runtime.comm_incoming SET processed=1 WHERE id=? AND
      thread_id IN (SELECT id FROM runtime.threads WHERE owner=? AND mode=?)`).run(runId.parse(id),owner,mode);
  }
  function cursor() {
    return db.prepare('SELECT COALESCE(MAX(i.rowid),0)' + from + ownerFilter).pluck().get(owner,mode) as number;
  }
  return { capture,read,destinations,notices,observed,cursor };
}
