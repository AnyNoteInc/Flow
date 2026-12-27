import { correspondence, commHash } from './comms.js';
import { type MessageNotice } from './comm-events.js';
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  commThreadKey,commPost,commChannel,type CommPost,routedEvent, runId, watchDefinition, watchHit, watchOwner, watchView,
  type ExecutionMode, type RoutedEvent, type SourceKind, type WatchDefinition, type WatchHit,
  type WatchRef, type WatchVerdict,
} from '@flow/shared';

type Row = {
  owner: string; definition: string; initialized: number | null; position: number | null;
  revision: number | null; fingerprint: string | null; updated_at: number | null; error: string | null;
};
type Origin = {id:string;content:string;key:string};
type MessageFilter = (item:WatchDefinition,initial:CommPost,event:MessageNotice)=>Decision;
const conversation = (item:WatchDefinition)=>commChannel.safeParse(item.source).success;
const anchorHash=(post:CommPost)=>commHash([post.actor,post.target,post.externalId]);
type Event = { position: number; payload: string; id: string };
type Decision = 'ignore' | 'match' | 'check' | 'denied';
type Filter = (owner: string, item: WatchDefinition, event: RoutedEvent, previous: string | null) => Decision;
const select = `SELECT w.owner,w.definition,s.initialized,s.position,s.revision,s.fingerprint,s.updated_at,s.error
  FROM watches w LEFT JOIN runtime.watch_state s ON w.id=s.watch_id
  WHERE w.mode=? AND w.definition IS NOT NULL AND json_extract(w.definition,'$.version') IS NULL`;
const waiting = ` AND json_extract(w.definition,'$.status')='waiting'`;
const definition = (row: Row) => watchDefinition.parse(JSON.parse(row.definition));
/** A row that cannot be read any more never stops the others or the start of the application. */
const legible = (row: Row) => watchDefinition.safeParse(JSON.parse(row.definition)).success;
function view(row: Row) {
  return watchView.parse({ ...definition(row), error: row.error, checkedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null });
}
function fingerprint(event: RoutedEvent) {
  return event.change?.commentId ?? event.state ?? event.fingerprint;
}

export function watchStore(db: Database.Database, mode: ExecutionMode, notify: (hit: WatchHit) => void) {
  function lookup(owner: string, id: string) {
    const row = db.prepare<[string, string, string], Row>(select + ' AND w.owner=? AND w.id=?')
      .get(mode, watchOwner.parse(owner), runId.parse(id));
    if (!row) throw new Error('Unknown watch');
    return row;
  }
  function get(owner: string, id: string) { return view(lookup(owner, id)); }
  function list(owner: string) {
    return db.prepare<[string, string], Row>(select + ' AND w.owner=? ORDER BY w.rowid DESC')
      .all(mode, watchOwner.parse(owner)).filter(legible).map(view);
  }
  function active() {
    return db.prepare<[string], Row>(select + waiting + ' ORDER BY w.expires_at')
      .all(mode).filter(legible).map(row => ({ owner: row.owner, item: definition(row) }));
  }
  function audit(item: WatchDefinition, event: string, now: number) {
    db.prepare('INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,?,?,?)')
      .run(now, item.creator, 'watch.' + event, item.id, JSON.stringify([item.source, item.revision]));
  }
  function seedMessage(item: WatchDefinition, now:number, denied:boolean,before?:number) {
    const owner = watchOwner.parse(db.prepare('SELECT owner FROM watches WHERE id=? AND mode=?').pluck().get(item.id,mode));
    const store = correspondence(db,mode,owner);
    db.prepare('DELETE FROM runtime.watch_checks WHERE watch_id=?').run(item.id);
    db.prepare(`INSERT OR IGNORE INTO watched_threads(owner,mode,identity,thread_id)
      SELECT owner,mode,comm_key,id FROM runtime.threads WHERE id=? AND owner=? AND mode=? AND source=? AND comm_key IS NOT NULL`)
      .run(item.target,owner,mode,item.source);
    const ref=db.prepare<[string],{message_key:string;fingerprint:string}>('SELECT message_key,fingerprint FROM watch_message_refs WHERE watch_id=?').get(item.id);
    const origin=item.creator==='process' && item.runId && !ref ?
      db.prepare<[string,string],{key:string;cursor:number}>(`SELECT m.comm_key AS key,s.reply_cursor AS cursor
        FROM runtime.comm_steps s JOIN runtime.comm_incoming i ON i.id=s.event_id AND s.thread_id=i.thread_id
        JOIN runtime.messages m ON i.message_id=m.id AND i.revision=m.comm_revision
        JOIN runtime.comm_outbox o ON s.operation=o.operation AND o.thread_id=s.thread_id AND o.state='confirmed'
        WHERE s.run_id=? AND s.thread_id=? AND s.watch_id IS NULL AND s.reply_cursor IS NOT NULL`)
        .get(item.runId,item.target) : undefined;
    if (item.creator==='process' && !ref) {
      if (!origin || !db.prepare('UPDATE runtime.comm_steps SET watch_id=? WHERE run_id=? AND thread_id=? AND watch_id IS NULL')
        .run(item.id,item.runId,item.target).changes) throw new Error('Unbound message wait');
    }
    const key=ref?.message_key ?? origin?.key ?? null;
    const anchor = db.prepare<unknown[],Origin>(`SELECT m.id,m.content,m.comm_key AS key FROM runtime.messages m JOIN runtime.threads t ON t.id=m.thread_id
      WHERE t.id=? AND t.mode=? AND t.owner=? AND t.source=? AND m.role='incoming'
      AND (? IS NULL OR m.ts<?) AND (? IS NULL OR m.comm_key=?)
      ORDER BY m.ts DESC,m.rowid DESC LIMIT 1`).get(item.target,mode,owner,item.source,before??null,before??null,key,key);
    const post = anchor && commPost.parse(JSON.parse(anchor.content));
    if (anchor && post && !ref) db.prepare('INSERT INTO watch_message_refs(watch_id,message_key,fingerprint) VALUES(?,?,?)')
      .run(item.id,anchor.key,anchorHash(post));
    if (post) db.prepare('UPDATE watched_threads SET last_at=MAX(last_at,?) WHERE thread_id=?').run(post.at,item.target);
    const grant = post && store.access(post.target);
    const baseline = !!post && (!ref || ref.fingerprint===anchorHash(post)) && !!grant?.enabled && !denied && !['deleted','service'].includes(post.kind);
    db.prepare(`INSERT OR REPLACE INTO runtime.watch_state
      (watch_id,updated_at,cursor,initialized,position,revision,fingerprint,error) VALUES(?,?,?,?,?,?,?,?)`)
      .run(item.id,baseline?now:0,anchor?.id??null,Number(baseline),origin?.cursor ?? (before===undefined?store.events.cursor():0),grant?.revision??0,
        post?anchorHash(post):null,denied?'denied':baseline?null:'unavailable');
  }
  function seed(item: WatchDefinition, now: number, denied: boolean) {
    if (conversation(item)) return seedMessage(item,now,denied);
    const cursor = db.prepare('SELECT cursor FROM runtime.connector_cursors WHERE source=?').pluck().get(item.source + ':' + mode);
    const last = db.prepare(`SELECT rowid AS position,payload FROM runtime.events WHERE mode=? AND origin_id IS NULL
      AND source=? AND external_id=? AND event_type=? AND json_extract(payload,'$.project')=?
      AND json_extract(payload,'$.change.field') IS ? ORDER BY rowid DESC LIMIT 1`)
      .get(mode, item.source, item.target, item.condition.event, item.project, item.condition.field ?? null) as Event | undefined;
    const event = last && routedEvent.parse(JSON.parse(last.payload));
    db.prepare(`INSERT OR REPLACE INTO runtime.watch_state
      (watch_id,updated_at,cursor,initialized,position,revision,fingerprint,error) VALUES(?,?,?,?,?,?,?,?)`)
      .run(item.id, cursor ? now : 0, cursor ?? null, Number(!!cursor), last?.position ?? 0,
        event?.change?.revision ?? 0, event ? fingerprint(event) : null, denied ? 'denied' : null);
  }
  function create(owner: string, raw: WatchDefinition, limit: number, now: number, denied: boolean) {
    const item = watchDefinition.parse(raw);
    return db.transaction(() => {
      const count = db.prepare('SELECT count(*) FROM watches w WHERE w.mode=? AND w.owner=?' + waiting)
        .pluck().get(mode, watchOwner.parse(owner));
      if (conversation(item)) {
        const store = correspondence(db,mode,owner);
        const target = store.get(item.target);
        if (denied || target.channel!==item.source || !store.access(target.target).enabled ||
            target.status==='removed' || target.posts.findLast(p=>!p.self)?.kind==='service')
          throw new Error('Unavailable conversation');
      }
      if (Number(count) >= limit || item.status !== 'waiting' || item.revision !== 1 || Date.parse(item.expiresAt) <= now)
        throw new Error('Watch unavailable');
      db.prepare('INSERT INTO watches(id,owner,mode,source,target,expires_at,definition) VALUES(?,?,?,?,?,?,?)')
        .run(item.id, owner, mode, item.source, item.target, Date.parse(item.expiresAt), JSON.stringify(item));
      seed(item, now, denied);
      audit(item, 'created', now);
      return get(owner, item.id);
    }).immediate();
  }
  function write(item: WatchDefinition, retainChecks = false) {
    db.prepare('UPDATE watches SET definition=?, expires_at=? WHERE id=? AND mode=?')
      .run(JSON.stringify(watchDefinition.parse(item)), Date.parse(item.expiresAt), item.id, mode);
    if (retainChecks) db.prepare('UPDATE runtime.watch_checks SET revision=? WHERE watch_id=? AND revision=?')
      .run(item.revision, item.id, item.revision - 1);
    else db.prepare('DELETE FROM runtime.watch_checks WHERE watch_id=?').run(item.id);
  }
  function revise(owner: string, ref: WatchRef, patch: Partial<WatchDefinition>, now: number, denied: boolean) {
    return db.transaction(() => {
      const current = definition(lookup(owner, ref.id));
      if (current.status !== 'waiting' || current.revision !== ref.revision) throw new Error('Stale watch');
      const item = watchDefinition.parse({ ...current, ...patch, revision: current.revision + 1 });
      if (item.status === 'waiting' && (Date.parse(current.expiresAt) <= now || Date.parse(item.expiresAt) <= now)) throw new Error('Expired');
      if (item.id !== ref.id || item.creator !== current.creator || item.source !== current.source ||
          item.target !== current.target || item.project !== current.project || item.runId !== current.runId ||
          item.threadId !== current.threadId || item.createdAt !== current.createdAt) throw new Error('Target changed');
      const sameCondition = JSON.stringify(item.condition) === JSON.stringify(current.condition);
      const sameAction = JSON.stringify(item.action) === JSON.stringify(current.action);
      write(item, item.status === 'waiting' && sameCondition && sameAction);
      if (!sameCondition) seed(item, now, denied);
      audit(item, item.status === 'cancelled' ? 'cancelled' : 'updated', now);
      return get(owner, ref.id);
    }).immediate();
  }
  function finish(item: WatchDefinition, now: number, eventId?: string, summary?: string) {
    const expired = !eventId;
    let messageDigest:string|undefined,accessRevision:number|undefined;
    if (conversation(item)) {
      const owner=watchOwner.parse(db.prepare('SELECT owner FROM watches WHERE id=? AND mode=?').pluck().get(item.id,mode));
      const store=correspondence(db,mode,owner);
      try {
        const latest=store.get(item.target);
        const access=store.access(latest.target);
        const source=eventId ? store.events.read(eventId) : undefined;
        if (access.enabled) accessRevision=access.revision;
        const inbound=latest.posts.findLast(post=>!post.self);
        const row=db.prepare<[string,string],{fingerprint:string;content:string}>(`SELECT w.fingerprint,m.content FROM watch_message_refs w
          JOIN runtime.messages m ON m.comm_key=w.message_key WHERE w.watch_id=? AND m.thread_id=? AND m.role='incoming'`)
          .get(item.id,item.target);
        const initial=row && commPost.parse(JSON.parse(row.content));
        const destination=initial?.target;
        const same=initial && inbound && anchorHash(initial)===row!.fingerprint && initial.actor===inbound.actor &&
          !['deleted','service'].includes(initial.kind) && !['deleted','service'].includes(inbound.kind) &&
          commThreadKey(initial.target)===commThreadKey(inbound.target) && (destination?.channel!=='mail' ||
          inbound.target.channel==='mail' && inbound.target.from===destination.from && inbound.target.recipient===destination.recipient &&
          inbound.target.subject.replace(/^(re:\s*)+/i,'').toLowerCase()===destination.subject.replace(/^(re:\s*)+/i,'').toLowerCase());
        if (access.enabled && same && (!eventId || source && source.thread===latest.id && source.revision===access.revision &&
            commHash(source.post)===commHash(inbound))) messageDigest=latest.digest;
      } catch { /* A missing conversation can expire but cannot authorize a response. */ }
    }
    const receipt = watchHit.parse({
      messageDigest,accessRevision,
      id: randomUUID(), watchId: item.id, revision: item.revision, eventId, runId: item.runId, creator: item.creator,
      source: item.source, target: item.target, project: item.project, expired, at: new Date(now).toISOString(),
      action: expired ? { kind: item.onExpiry } : item.action,
      summary: summary ?? 'Срок наблюдения истёк.',
    });
    const result = db.prepare('INSERT OR IGNORE INTO runtime.watch_hits(id,watch_id,event_id,ts,receipt) VALUES(?,?,?,?,?)')
      .run(receipt.id, item.id, eventId ?? null, now, JSON.stringify(receipt));
    if (expired || !item.repeat) write({ ...item, status: expired ? 'expired' : 'triggered', revision: item.revision + 1 });
    if (!result.changes) return;
    notify(receipt);
    audit(item, expired ? 'expired' : 'triggered', now);
    return receipt;
  }
  function expire(now: number) {
    return db.transaction(() => {
      const items = db.prepare<[string, number], Row>(select + waiting + ' AND w.expires_at<=?').all(mode, now).filter(legible);
      return items.flatMap(row => {
        const hit = finish(definition(row), now);
        return hit ? [{ owner: row.owner, hit }] : [];
      });
    }).immediate();
  }
  function observe(id: string, now: number, filter: Filter) {
    return db.transaction(() => {
      const raw = db.prepare('SELECT rowid AS position,payload,id FROM runtime.events WHERE id=? AND mode=? AND origin_id IS NULL')
        .get(runId.parse(id), mode) as Event | undefined;
      if (!raw) throw new Error('Unknown event');
      const event = routedEvent.parse(JSON.parse(raw.payload));
      const matches = db.prepare<[string, string, string, number], Row>(select + waiting +
        ' AND w.source=? AND w.target=? AND w.expires_at>?').all(mode, event.source, event.externalId, now);
      const hits: { owner: string; hit: WatchHit }[] = [];
      for (const row of matches) {
        const item = definition(row);
        if (item.project !== event.project || item.condition.event !== event.eventType ||
            item.condition.field !== event.change?.field || (row.position ?? 0) >= raw.position) continue;
        if (row.position === null) { seed(item, now, false); continue; }
        const revision = event.change?.revision ?? 0;
        // A pipeline keeps its id while its status changes; anything else repeated is the same event.
        if (revision && (revision < (row.revision ?? 0) || revision === row.revision && fingerprint(event) === row.fingerprint)) continue;
        const comment = event.change?.commentId;
        if (comment && db.prepare(`SELECT 1 FROM runtime.events WHERE mode=? AND origin_id IS NULL
          AND source=? AND external_id=? AND event_type=? AND json_extract(payload,'$.project')=?
          AND json_extract(payload,'$.change.commentId')=? AND rowid<? LIMIT 1`)
          .get(mode, event.source, event.externalId, event.eventType, event.project, comment, raw.position)) continue;
        const decision = filter(row.owner, item, event, row.fingerprint);
        db.prepare(`UPDATE runtime.watch_state SET position=?,revision=?,fingerprint=?,updated_at=?,error=? WHERE watch_id=?`)
          .run(raw.position, revision, fingerprint(event), now, decision === 'denied' ? 'denied' : null, item.id);
        if (!row.initialized || event.change?.baseline || decision === 'denied' || decision === 'ignore') continue;
        if (decision === 'check') {
          db.prepare('INSERT OR IGNORE INTO runtime.watch_checks(watch_id,revision,event_id) VALUES(?,?,?)')
            .run(item.id, item.revision, raw.id);
          continue;
        }
        const hit = finish(item, now, id, event.title);
        if (hit) hits.push({ owner: row.owner, hit });
      }
      return hits;
    }).immediate();
  }
  function observeMessage(owner:string,id:string,now:number,filter:MessageFilter) {
    return db.transaction(()=>{
      const store = correspondence(db,mode,owner);
      const event = store.events.read(id);
      const hits:{owner:string;hit:WatchHit}[]=[];
      if (!event) return hits;
      const matches = db.prepare<[string,string,string,number],Row>(select + waiting +
        ' AND w.owner=? AND w.target=? AND w.expires_at>?').all(mode,owner,event.thread,now);
      if (!matches.length) return hits;
      const permission=store.access(event.post.target);
      const prior=db.prepare('SELECT last_at FROM watched_threads WHERE thread_id=? AND owner=? AND mode=?')
        .pluck().get(event.thread,owner,mode);
      for (let row of matches) {
        const item=definition(row);
        if (item.source!==event.post.target.channel || (row.position??0)>=event.sequence) continue;
        if (!permission.enabled || permission.revision!==event.revision) continue;
        if (item.creator==='process') {
          const bound=item.runId && store.stepFor(item.runId);
          if (!bound || bound.watch!==item.id || bound.id!==event.thread || bound.delivered===null ||
              event.post.at<=bound.delivered || bound.cursor===null || event.sequence<=bound.cursor) continue;
        }
        if (!row.initialized) {
          if (typeof prior!=='number' || event.post.at<=prior) continue;
          seedMessage(item,now,false,event.post.at);
          row=lookup(owner,item.id);
          if (!row.initialized) {seedMessage(item,now,false);continue;}
        }
        if (row.revision!==event.revision) {seedMessage(item,now,false);continue;}
        const original = db.prepare(`SELECT content FROM runtime.messages WHERE thread_id=? AND role='incoming'
          AND id=(SELECT cursor FROM runtime.watch_state WHERE watch_id=?)`).pluck().get(item.target,item.id);
        const post=typeof original==='string' ? commPost.parse(JSON.parse(original)) : undefined;
        const decision=post && anchorHash(post)===row.fingerprint ? filter(item,post,event) : 'denied';
        db.prepare('UPDATE runtime.watch_state SET position=?,updated_at=?,error=? WHERE watch_id=?')
          .run(event.sequence,now,decision==='denied'?'denied':null,item.id);
        if (decision==='check') {
          db.prepare('INSERT OR IGNORE INTO runtime.watch_checks(watch_id,revision,event_id) VALUES(?,?,?)')
            .run(item.id,item.revision,id);
        } else if (decision==='match') {
          const hit=finish(item,now,id,'Получен ответ в беседе.');
          if (hit) hits.push({owner,hit});
        }
      }
      db.prepare('UPDATE watched_threads SET last_at=MAX(last_at,?) WHERE thread_id=? AND owner=? AND mode=?')
        .run(event.post.at,event.thread,owner,mode);
      return hits;
    }).immediate();
  }
  function messageCandidate(owner:string,item:WatchDefinition,id:string) {
    const store=correspondence(db,mode,owner), event=store.events.read(id);
    if (!event || event.thread!==item.target || event.post.target.channel!==item.source || event.post.revision!==1) return;
    const access=store.access(event.post.target);
    if (!access.enabled || access.revision!==event.revision) return;
    const anchor=db.prepare(`SELECT m.content FROM runtime.watch_state s JOIN runtime.messages m ON s.cursor=m.id
      WHERE s.watch_id=? AND s.revision=? AND s.initialized=1 AND s.position>=? AND m.thread_id=? AND m.role='incoming'`)
      .pluck().get(item.id,event.revision,event.sequence,item.target);
    if (typeof anchor!=='string') return;
    const post=commPost.parse(JSON.parse(anchor));
    if (post.kind==='deleted' || anchorHash(post)!==lookup(owner,item.id).fingerprint) return;
    return event;
  }
  function check(owner: string,excludeTelegram=false) {
    while (true) {
    const row = db.prepare(`SELECT w.owner,w.definition,c.event_id AS eventId,e.payload
      FROM runtime.watch_checks c JOIN watches w ON w.id=c.watch_id JOIN runtime.events e ON e.id=c.event_id
      WHERE w.mode=? AND e.mode=? AND w.owner=? AND c.revision=json_extract(w.definition,'$.revision')` + waiting +
      (excludeTelegram ? ` AND w.source<>'telegram'`:'')+' ORDER BY c.rowid LIMIT 1').get(mode, mode, watchOwner.parse(owner)) as (Row & { eventId: string; payload: string }) | undefined;
    if (!row) return;
    const item=definition(row);
    const message=conversation(item) ? messageCandidate(owner,item,row.eventId) : undefined;
    if (conversation(item) && !message) {
      db.prepare('DELETE FROM runtime.watch_checks WHERE watch_id=? AND event_id=?').run(item.id,row.eventId);
      continue;
    }
    const event=conversation(item)?{title:message?.post.text??''}:routedEvent.parse(JSON.parse(row.payload));
    return {owner:row.owner,item,eventId:row.eventId,event};
    }
  }
  function resolve(owner: string, ref: WatchRef, id: string, now: number, result: WatchVerdict | 'denied' | 'check') {
    return db.transaction(() => {
      const item = definition(lookup(owner, ref.id));
      if (item.status !== 'waiting' || item.revision !== ref.revision ||
          !db.prepare('DELETE FROM runtime.watch_checks WHERE watch_id=? AND revision=? AND event_id=?')
            .run(item.id, ref.revision, id).changes) return;
      if (Date.parse(item.expiresAt) <= now) return finish(item, now);
      if (conversation(item) && !messageCandidate(owner,item,id)) return;
      db.prepare('UPDATE runtime.watch_state SET error=?,updated_at=? WHERE watch_id=?')
        .run(typeof result === 'string' ? result : null, now, item.id);
      if (typeof result !== 'string' && result.match) return finish(item, now, id, result.summary);
    }).immediate();
  }
  function permissions(permitted: (owner: string, item: WatchDefinition) => boolean, current?:string,now=Date.now(),deferTelegram=false) {
    db.transaction(() => {
      for (const { owner, item } of active()) {
        if (conversation(item) && owner!==current) continue;
        if (item.source==='telegram' && deferTelegram) {
          const store=correspondence(db,mode,owner);
          try {
            const access=store.access(store.get(item.target).target);
            if (access.enabled && access.revision===lookup(owner,item.id).revision) continue;
          } catch { /* A missing baseline cannot be processed. */ }
        }
        if (permitted(owner, item)) {
          if (conversation(item)) {
            const row=lookup(owner,item.id);
            const store=correspondence(db,mode,owner);
            if (!row.initialized || row.error==='denied' || row.revision!==store.access(store.get(item.target).target).revision)
              seedMessage(item,now,false);
          }
          db.prepare("UPDATE runtime.watch_state SET error=NULL WHERE watch_id=? AND error='denied'").run(item.id);
        } else {
          db.prepare("UPDATE runtime.watch_state SET error='denied' WHERE watch_id=?").run(item.id);
          db.prepare('DELETE FROM runtime.watch_checks WHERE watch_id=?').run(item.id);
        }
      }
    }).immediate();
  }
  function checked(source: SourceKind, now: number, online: boolean) {
    const cursor = db.prepare('SELECT cursor FROM runtime.connector_cursors WHERE source=?').pluck().get(source + ':' + mode);
    db.prepare(`UPDATE runtime.watch_state SET updated_at=?,initialized=MAX(initialized,?),cursor=?,
      error=CASE WHEN error IN ('denied','check') THEN error ELSE ? END WHERE watch_id IN
      (SELECT id FROM watches w WHERE w.mode=? AND w.source=?` + waiting + ')')
      .run(now, Number(!!cursor && online), cursor ?? null, online ? null : 'unavailable', mode, source);
  }
  function hits(owner: string) {
    return db.prepare(`SELECT h.receipt FROM runtime.watch_hits h JOIN watches w ON h.watch_id=w.id
      WHERE w.owner=? AND w.mode=? AND h.receipt IS NOT NULL
      AND json_extract(h.receipt,'$.version') IS NULL ORDER BY h.ts DESC,h.rowid DESC LIMIT 100`)
      .pluck().all(watchOwner.parse(owner), mode).flatMap(raw => watchHit.safeParse(JSON.parse(String(raw))).data ?? []);
  }
  function restore(now: number, permitted: (owner: string, item: WatchDefinition) => boolean) {
    db.transaction(() => {
      // Separate WAL files may reach disk in different orders. The receipt
      // takes precedence over an older waiting definition after a crash.
      const latest = db.prepare('SELECT receipt FROM runtime.watch_hits WHERE watch_id=? AND receipt IS NOT NULL ORDER BY rowid DESC LIMIT 1').pluck();
      for (const row of db.prepare<[string], Row>(select + waiting).all(mode).filter(legible)) {
        const item = definition(row);
        const saved = latest.get(item.id);
        const hit = saved ? watchHit.safeParse(JSON.parse(String(saved))).data : undefined;
        if (hit && hit.watchId === item.id && (hit.expired || (!item.repeat && hit.revision >= item.revision))) {
          write({ ...item, status: hit.expired ? 'expired' : 'triggered', revision: Math.max(hit.revision, item.revision) + 1 });
          audit(item, 'recovered', now);
        } else if (conversation(item) && item.creator==='process' &&
            (!item.runId || correspondence(db,mode,row.owner).stepFor(item.runId)?.watch!==item.id)) {
          // A reset removes the execution and its approval evidence. Leave
          // independent user watches in place and free the process watch slot.
          write({ ...item, status:'cancelled', revision:item.revision+1, runId:undefined });
          audit(item,'cancelled',now);
        } else if (row.position === null) seed(item, now, !permitted(row.owner, item));
      }
    }).immediate();
  }
  return { create, revise, get, list, active, hits, permissions, observe,observeMessage, check, resolve, expire, checked, restore };
}
