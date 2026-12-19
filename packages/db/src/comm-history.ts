import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  commHistory,commReceipt,commChannel,digest,runId, type CommAccess,type CommHistoryEntry,type ExecutionMode,
} from '@flow/shared';

const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
export const activityKey=(mode:ExecutionMode,id:string,kind:string,at:number)=>hash([mode,id,kind,at].join(':'));
export function audience(mode:ExecutionMode,owner:string,channel:string,connection:string,revision?:number) {
  return hash(JSON.stringify(['activity',mode,owner,channel,connection,revision]));
}
export function audiences(mode:ExecutionMode,grants:readonly (CommAccess & {owner:string})[]) {
  return grants.filter(g=>g.enabled).flatMap(g=>[audience(mode,g.owner,g.channel,g.connection),
    audience(mode,g.owner,g.channel,g.connection,g.revision)]);
}

type Context={owner:string;source:string;connection:string;thread:string;created:number};
type RecordRow=Context & {
  kind:CommHistoryEntry['kind'];at:number;version:number;digest:string;id:string;run:string|null;
  operation:string|null;receipt:string|null;proof:string|null;
};
type Selection={thread?:string;owner?:string;approvals:number;audit:number};
const columns='t.owner,t.source,t.connection,t.id AS thread';
const source=` JOIN runtime.inbox_items i ON i.id=t.id AND i.mode=t.mode AND json_extract(i.content,'$.kind')='comm'
  WHERE t.mode=? AND t.comm_key IS NOT NULL AND (? IS NULL OR t.owner=?) AND (? IS NULL OR t.id=?)`;

// Decisions are immutable. A receipt can confirm only the matching approved
// snapshot. Never infer a delivery from a button, a sent label, or the echo.
export function records(db:Database.Database,mode:ExecutionMode,selection:Selection) {
  const {owner,thread,approvals,audit}=selection;
  const params=[mode,owner??null,owner??null,thread??null,thread??null];
  const decisions=db.prepare<unknown[],RecordRow>(`SELECT ${columns},
      coalesce((SELECT p.ts FROM runtime.audit_log p WHERE p.action='comm.pending' AND p.target=t.id
        AND json_extract(p.fields,'$[0]')<=a.version ORDER BY p.id DESC LIMIT 1),i.created_at) AS created,a.id,a.ts AS at,a.version,a.digest,a.decision AS kind,
      json_extract(a.snapshot,'$[3].runId') AS run,o.operation,NULL AS receipt,NULL AS proof
    FROM runtime.approvals a JOIN runtime.threads t ON t.id=a.item_id
    LEFT JOIN runtime.comm_outbox o ON o.approval_id=a.id AND o.thread_id=t.id ${source}
    AND a.rowid>? AND a.actor='user' AND a.decision IN ('edit','approve','reject','later','resume')
    AND json_extract(a.snapshot,'$[0]')=t.owner AND json_extract(a.snapshot,'$[1]')=t.mode`).all(...params,approvals);
  const drafts=db.prepare<unknown[],RecordRow>(`SELECT ${columns},i.created_at AS created,'draft:'||a.id AS id,a.ts AS at,'draft' AS kind,
      json_extract(a.fields,'$[0]') AS version,json_extract(a.fields,'$[1]') AS digest,
      json_extract(a.fields,'$[2]') AS run,NULL AS operation,NULL AS receipt,NULL AS proof
    FROM runtime.audit_log a JOIN runtime.threads t ON t.id=a.target ${source}
    AND a.id>? AND a.actor='system' AND a.action='comm.draft'`).all(...params,audit);
  const sent=db.prepare<unknown[],RecordRow>(`SELECT ${columns},i.created_at AS created,'sent:'||o.operation AS id,o.updated_at AS at,a.version,
      a.digest,'sent' AS kind,json_extract(a.snapshot,'$[3].runId') AS run,o.operation,o.receipt,a.snapshot AS proof
    FROM runtime.audit_log l JOIN runtime.comm_outbox o ON o.operation=json_extract(l.fields,'$[0]') AND o.thread_id=l.target
    JOIN runtime.approvals a ON a.id=o.approval_id AND a.item_id=o.thread_id
    JOIN runtime.threads t ON t.id=a.item_id ${source} AND l.id>? AND l.action='comm.sent' AND l.actor='system'
    AND a.actor='user' AND a.decision='approve' AND o.state='confirmed' AND o.receipt IS NOT NULL
    AND json_extract(l.fields,'$[1]')=a.digest AND json_extract(a.snapshot,'$[0]')=t.owner
    AND json_extract(a.snapshot,'$[1]')=t.mode AND json_extract(a.snapshot,'$[3].target')=json_extract(o.receipt,'$.target')
    GROUP BY o.operation`).all(...params,audit).filter(row=>{
      if (!row.proof || !row.receipt || hash(row.proof)!==row.digest) return false;
      const proof=commReceipt.safeParse(JSON.parse(row.receipt));
      return proof.success && proof.data.operation===row.operation && proof.data.digest===row.digest;
    });
  return [...decisions,...drafts,...sent].map(row=>({
    ...row,source:commChannel.parse(row.source),key:activityKey(mode,row.id,row.kind,row.at),
    audience:audience(mode,row.owner,row.source,row.connection),
  }));
}

export function conversationHistory(db:Database.Database,mode:ExecutionMode,owner:string,id:string) {
  const rows=records(db,mode,{owner,thread:runId.parse(id),approvals:0,audit:0});
  const location=db.prepare<[string,string],{session:string;seq:number}>(`SELECT session,seq FROM runtime.activity_events
    WHERE mode=? AND event_key=? AND session IS NOT NULL AND seq IS NOT NULL`);
  const entries=rows.map(row=>{
    const {kind,key,at,version,operation}=row;
    const system=kind==='sent'||kind==='draft';
    return {key,at,kind,version,digest:digest.parse(row.digest),actor:system?'system':'user',
      decision:system?undefined:row.id,operation:operation??undefined,runId:row.run??undefined,log:location.get(mode,key)};
  }).sort((a,b)=>b.at-a.at || b.version-a.version || Number(b.kind==='sent')-Number(a.kind==='sent')).slice(0,100);
  const runs=db.prepare(`SELECT r.id FROM runtime.runs r JOIN runtime.threads t ON t.id=?
    WHERE r.mode=? AND t.mode=r.mode AND t.owner=? AND r.history_pruned_at IS NULL AND (
      EXISTS(SELECT 1 FROM runtime.comm_origins o WHERE o.thread_id=t.id AND o.run_id=r.id) OR
      EXISTS(SELECT 1 FROM runtime.comm_steps s WHERE s.thread_id=t.id AND s.run_id=r.id) OR
      EXISTS(SELECT 1 FROM runtime.events e JOIN runtime.comm_incoming i ON e.origin_id=i.id
        WHERE e.id=r.event_id AND i.thread_id=t.id))
    ORDER BY r.rowid DESC LIMIT 50`).pluck().all(id,mode,owner);
  return commHistory.parse({entries,runs});
}
