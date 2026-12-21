import { conversationHistory } from './comm-history.js';
import { messageEvents, type MessageRoutes } from './comm-events.js';
import { communicationPolicy } from './comm-policy.js';
import { communicationOutbox } from './comm-outbox.js';
import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  commText, commDecision, type CommDecision, commAccess, type CommAccess, commAnalysis, type CommAnalysis, commBatch, commChannel, commDetail, commList, commPost, commQuery, commRow, commThreadKey,
  digest, needsReply, referenceName, runId,
  type CommLimits, type CommBatch, type CommChannel, type CommDetail, type CommPost, type CommQuery, type ExecutionMode,
} from '@flow/shared';

export const commHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const answeredElsewhere = 'Вы ответили в самом мессенджере.';
type Key = { channel: CommChannel; connection: string };
type Thread = { id: string; comm_key: string; comm_version: number; comm_state: string | null };
type State = Pick<CommDetail, 'status' | 'previous' | 'analysis' | 'draft' | 'operation' | 'approvedDigest' | 'receipt' | 'until' | 'runId'>;
type Stored = { id: string; thread_id: string; comm_revision: number; content: string };
type Readable = (target: CommPost['target']) => boolean;
// A private thread reference survives rebuilding the runtime. Its namespace
// includes the account and mode. No provider name, address or text is exposed.
function threadIdentity(owner:string,mode:ExecutionMode,key:string) {
  const hash=commHash(['thread',owner,mode,key]);
  return [hash.slice(0,8),hash.slice(8,12),'8'+hash.slice(13,16),'a'+hash.slice(17,20),hash.slice(20,32)].join('-');
}
const decode = (item: Stored) => commPost.parse(JSON.parse(item.content));

export function correspondence(db: Database.Database, mode: ExecutionMode, identity: string) {
  const owner = digest.parse(identity);
  const events = messageEvents(db,owner,mode);
  const policy = communicationPolicy(db,owner,mode);
  const owned = 'owner=? AND mode=? AND comm_key IS NOT NULL';
  const select = 'SELECT id,comm_key,comm_version,comm_state FROM runtime.threads WHERE ' + owned;
  const keyFor = (post: CommPost) => commHash(commThreadKey(post.target));
  const connector = (key: Key) => 'comm-' + commHash([owner, mode, key.channel, key.connection]);
  function access({ channel, connection }: Key): CommAccess {
    const row = db.prepare<[string, string, string, string], { enabled: number; comm_settings: string }>(
      'SELECT enabled,comm_settings FROM connectors WHERE id=? AND kind=? AND comm_owner=? AND comm_mode=?')
      .get(connector({channel, connection}), channel, owner, mode);
    return commAccess.parse({ ...row ? JSON.parse(row.comm_settings) : { revision: 0, allowReply: false },
      enabled: !!row?.enabled, channel, connection });
  }
  function registered(key: Key) {
    return !!db.prepare('SELECT 1 FROM connectors WHERE id=? AND kind=? AND comm_owner=? AND comm_mode=?')
      .get(connector(key),key.channel,owner,mode);
  }
  function suggest(raw: Key) {
    const { channel,connection } = commAccess.parse({ ...raw,revision:0,enabled:false,allowReply:false });
    db.prepare('INSERT INTO connectors(id,kind,comm_owner,comm_mode,enabled,comm_settings) VALUES(?,?,?,?,0,?)')
      .run(connector({channel,connection}),channel,owner,mode,JSON.stringify({revision:0,allowReply:false}));
  }
  function configure(raw: CommAccess) {
    const input = commAccess.parse(raw);
    db.transaction(() => {
      const { channel, connection, enabled, allowReply, revision } = input;
      if (access(input).revision !== revision) throw new Error('Stale permissions');
      const result = db.prepare(`INSERT INTO connectors(id,kind,comm_owner,comm_mode,enabled,comm_settings) VALUES(?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,comm_settings=excluded.comm_settings
        WHERE kind=excluded.kind AND comm_owner=excluded.comm_owner AND comm_mode=excluded.comm_mode`)
        .run(connector(input), channel, owner, mode, Number(enabled), JSON.stringify({ revision: revision+1, allowReply }));
      if (result.changes !== 1) throw new Error('Unknown connector');
      const rows = db.prepare<[string,string,string,string],Thread>(select +
        ' AND source=? AND connection=? AND comm_state IS NOT NULL').all(owner, mode, channel, connection);
      for (const row of rows) {
        const state: State = JSON.parse(row.comm_state!);
        const invalidated = voidPending(row.id, Date.now());
        set(row, invalidated ? { status: 'review', draft: state.draft, runId: state.runId } : state, Date.now());
      }
      db.prepare('INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,?,?,?)')
        .run(Date.now(), 'user', 'comm.access', connector(input), JSON.stringify([channel, connection, enabled, allowReply]));
    }).immediate();
  }
  function thread(id: string) {
    const row = db.prepare<[string,string,string],Thread>(select + ' AND id=?').get(owner, mode, runId.parse(id));
    if (!row) throw new Error('Unknown conversation');
    return row;
  }
  function snapshot(item: CommDetail) {
    const value = { ...item, digest: undefined, service: undefined };
    return [owner, mode, access(item.target).revision, value];
  }
  function read(row: Thread): CommDetail {
    if (!row.comm_state) throw new Error('No inbound message');
    const state: State = JSON.parse(row.comm_state);
    const records = db.prepare<[string,string],Stored>(`SELECT * FROM (
      SELECT * FROM (SELECT rowid AS seq,* FROM runtime.messages WHERE thread_id=? AND comm_key IS NOT NULL
        ORDER BY ts DESC,rowid DESC LIMIT 49)
      UNION SELECT * FROM (SELECT rowid AS seq,* FROM runtime.messages WHERE thread_id=? AND role='incoming'
        ORDER BY ts DESC,rowid DESC LIMIT 1)
    ) ORDER BY ts,seq`).all(row.id,row.id);
    const posts = records.map(decode);
    const latest = posts.findLast(p => !p.self);
    if (!latest || posts.some(p => keyFor(p) !== row.comm_key)) throw new Error('Changed conversation');
    const { target, author, subject, at, text } = latest;
    // Stable conversation IDs allow watches to survive a reset. A decision,
    // however, belongs to one specific copy of the inbound records.
    const source = commHash([records.map(record => record.id), posts]);
    const value = {
      ...state, id: row.id, version: row.comm_version, channel: target.channel, subject, author, at,
      service: latest.kind === 'service' ? true : undefined, excerpt: text.slice(0, 240).trimEnd(), urgent: state.analysis?.urgent ?? false, target, posts, source,
    };
    const item = commDetail.parse({ ...value, digest: '0'.repeat(64) });
    item.digest = commHash(snapshot(item));
    return item;
  }
  function set(row: Thread, state: State, now: number, generated=false) {
    const updated = db.prepare(`UPDATE runtime.threads SET comm_version=comm_version+1, comm_state=?, updated_at=?
      WHERE ${owned} AND id=? AND comm_version=?`).run(JSON.stringify(state), now, owner, mode, row.id, row.comm_version);
    if (!updated.changes) throw new Error('Stale conversation');
    const current = read(thread(row.id));
    const status = needsReply(current.status) ? 'pending' : current.status;
    const content = JSON.stringify({ kind: 'comm', owner, channel: current.channel, digest: current.digest, source: current.source });
    const saved = db.prepare(`INSERT INTO runtime.inbox_items(id,mode,title,status,created_at,version,content)
      VALUES(?,?,'Беседа',?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,version=excluded.version,
      content=excluded.content WHERE inbox_items.mode=excluded.mode AND json_extract(inbox_items.content,'$.kind')='comm'
      AND json_extract(inbox_items.content,'$.owner')=?`).run(row.id,mode,status,now,current.version,content,owner);
    if (saved.changes !== 1) throw new Error('Conflicting inbox item');
    if (needsReply(current.status) && (!row.comm_state || !needsReply(JSON.parse(row.comm_state).status))) {
      db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'system','comm.pending',?,?)")
        .run(now,current.id,JSON.stringify([current.version,current.digest]));
    }
    if (generated && current.status==='draft') {
      db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'system','comm.draft',?,?)")
        .run(now,current.id,JSON.stringify([current.version,current.digest,current.runId??null]));
    }
  }
  function current(key: Key) {
    const source = 'comm:' + commHash([owner, mode, commChannel.parse(key.channel), referenceName.parse(key.connection)]);
    const row = db.prepare<[string],{ cursor: string; comm_last: string; updated_at: number }>(
      'SELECT cursor,comm_last,updated_at FROM runtime.connector_cursors WHERE source=?').get(source);
    const checkpoint = db.prepare('SELECT comm_seen FROM connectors WHERE id=? AND comm_owner=? AND comm_mode=?')
      .pluck().get(connector(key), owner, mode);
    const rebuilding = !!checkpoint && row?.comm_last !== checkpoint;
    return { source, after: Number(row?.cursor ?? 0), last: row?.comm_last, at: rebuilding ? undefined : row?.updated_at, rebuilding, checkpoint };
  }
  type Page = Pick<CommBatch,'baseline'|'next'|'posts'>;
  function cursor(key: Key, recordedPage?: (after: number) => Page | undefined) {
    const { after, rebuilding, last, checkpoint } = current(key);
    // A crash can commit the runtime WAL ahead of the settings WAL. Advance
    // the checkpoint only given a verified, ordered prefix from the adapter.
    if (rebuilding && recordedPage && Number.isSafeInteger(after)) {
      let seen = false;
      for (let position = 0; position < after;) {
        const page = recordedPage(position);
        if (!page || page.next <= position || page.next > after || page.baseline !== (position === 0)) break;
        const stamp = commHash([position,page.next,page.baseline,page.posts.map(post => commPost.parse(post))]);
        if (stamp === checkpoint) seen = true;
        if (page.next === after && seen && stamp === last) {
          db.prepare('UPDATE connectors SET comm_seen=? WHERE id=? AND comm_owner=? AND comm_mode=? AND comm_seen=?')
            .run(last,connector(key),owner,mode,checkpoint);
        }
        position = page.next;
      }
    }
    return after;
  }
  function synced(key: Key, revision: number, now = Date.now()) {
    const permission = access(key);
    if (!permission.enabled || permission.revision !== revision) throw new Error('Inactive stream');
    const stream = current(key);
    if (stream.rebuilding) throw new Error('Unverified history');
    db.prepare('UPDATE runtime.connector_cursors SET updated_at=? WHERE source=?').run(now,stream.source);
  }
  function put(post: CommPost, baseline: boolean, now: number, routes?: MessageRoutes) {
    const { channel, connection } = post.target;
    const key = keyFor(post);
    const scope = channel === 'telegram' ? post.target.chat : channel === 'mattermost' ? post.target.room : '';
    const messageKey = commHash([mode, owner, channel, connection, scope, post.externalId]);
    const old = db.prepare<[string],Stored>('SELECT * FROM runtime.messages WHERE comm_key=?').get(messageKey);
    const content = JSON.stringify(post);
    if (old) {
      if (old.comm_revision > post.revision) return;
      // A live channel reads back the reply it sent. The stored copy with its operation stays; when
      // the channel read it first, the confirmation of the operation replaces it.
      if (post.self && post.kind !== 'deleted') {
        const mine = decode(old);
        if (mine.self && mine.text === post.text && !!mine.operation !== !!post.operation && keyFor(mine) === key) {
          if (post.operation) db.prepare('UPDATE runtime.messages SET content=? WHERE id=?').run(content, old.id);
          return;
        }
      }
      if (post.operation && old.comm_revision === post.revision) {
        const echo = decode(old);
        if (echo.operation === post.operation && echo.self && echo.text === post.text &&
            JSON.stringify(echo.target) === JSON.stringify(post.target)) return;
      }
      if (old.comm_revision === post.revision) {
        if (old.content !== content) throw new Error('Conflicting message');
        return;
      }
      const previous = decode(old);
      if (previous.kind === 'deleted') return;
      if (keyFor(previous) !== key || previous.actor !== post.actor || previous.self !== post.self)
        throw new Error('Message moved');
    }
    let row = db.prepare<[string,string,string], Thread>(select + ' AND comm_key=?').get(owner, mode, key);
    if (!row) {
      const saved = db.prepare('SELECT thread_id FROM watched_threads WHERE owner=? AND mode=? AND identity=?').pluck()
        .get(owner,mode,key);
      const id = saved ? runId.parse(saved) : threadIdentity(owner,mode,key);
      db.prepare(`INSERT INTO runtime.threads(id,owner,mode,source,connection,created_at,updated_at,comm_key)
        VALUES(?,?,?,?,?,?,?,?)`).run(id, owner, mode, channel, connection, now, now, key);
      row = thread(id);
    }
    if (old && row.id !== old.thread_id) throw new Error('Message binding changed');
    const earlier = row.comm_state && !post.self ? read(row) : undefined;
    const mid = old?.id ?? randomUUID();
    db.prepare(`INSERT INTO runtime.messages(id,thread_id,role,ts,content,comm_key,comm_revision)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET content=excluded.content,comm_revision=excluded.comm_revision,
      ts=excluded.ts WHERE messages.comm_key=excluded.comm_key AND messages.thread_id=excluded.thread_id`)
      .run(mid, row.id, post.self ? 'self' : 'incoming', post.at, content, messageKey, post.revision);
    if (post.self) return;
    const previous = earlier;
    const last = decode(db.prepare<[string], Stored>(`SELECT * FROM runtime.messages
      WHERE thread_id=? AND role='incoming' ORDER BY ts DESC,rowid DESC LIMIT 1`).get(row.id)!);
    const removed = last.kind === 'deleted';
    const preserve = previous?.draft && ['draft','review','later','manual','queued','unknown','failed'].includes(previous.status);
    const state: State = removed ? { status: 'removed' }
      : preserve ? { status: 'review', draft: previous.draft, runId: previous.runId, previous: previous.previous ?? {
        author: previous.author, text: previous.posts.findLast(p => !p.self)!.text, target: previous.target, source: previous.source,
      } }
      : baseline ? { status: 'info' }
      : { status: last.kind === 'manual' ? 'manual' : 'analyzing' };
    const canceled = voidPending(row.id, now);
    if (!canceled && previous?.operation && ['unknown','queued'].includes(previous.status)) {
      set(row, { status: 'unknown', draft: previous.draft, runId: previous.runId, previous: state.previous,
        approvedDigest: previous.approvedDigest, operation: previous.operation }, now);
    } else set(row, state, now);
    // Routing and watches consume this durable reference independently of analysis.
    if (!baseline && !old && post.kind !== 'deleted') {
      const permission = access(post.target);
      events.capture(row.id,mid,post,now,permission.revision,
        permission.enabled && last.externalId === post.externalId ? routes : undefined);
    }
    return row.id;
  }
  function ingest(raw: CommBatch, now = Date.now(), routes?: MessageRoutes) {
    const batch = commBatch.parse(raw);
    const stamp = commHash([batch.after, batch.next, batch.baseline, batch.posts]);
    return db.transaction(() => {
      const { source, after, last, rebuilding } = current(batch);
      if (after === batch.next && stamp === last) return [];
      if (batch.after !== after || (after === 0) !== batch.baseline) throw new Error('Out of order batch');
      const touched = new Set<string>();
      for (const post of batch.posts) {
        // Re-read the source up to and including the previously committed page
        // without generating work, including across interrupted rebuilds.
        const id = put(post, batch.baseline || rebuilding, now, routes);
        if (id) touched.add(id);
      }
      db.prepare(`INSERT INTO runtime.connector_cursors(source,cursor,updated_at,comm_last) VALUES(?,?,?,?)
        ON CONFLICT(source) DO UPDATE SET cursor=excluded.cursor, updated_at=excluded.updated_at,
        comm_last=excluded.comm_last, revision=revision+1`).run(source, String(batch.next), now, stamp);
      if (!rebuilding) db.prepare('UPDATE connectors SET comm_seen=? WHERE id=? AND comm_owner=? AND comm_mode=?')
        .run(stamp,connector(batch),owner,mode);
      return [...touched];
    }).immediate();
  }
  /** Where a live channel stopped reading (S6-17.5): opaque to the core, kept with the posts it brought. */
  function position(key: Key) {
    return db.prepare<[string], string>('SELECT cursor FROM runtime.connector_cursors WHERE source=?').pluck().get(current(key).source) ?? null;
  }
  /** The posts of one page of a live channel together with the position after it. A post that does not fit is skipped, not retried. */
  function append(key: Key, page: { after: string | null; next: string; posts: CommPost[] }, now = Date.now(), routes?: MessageRoutes) {
    return db.transaction(() => {
      if (position(key) !== page.after || !access(key).enabled) throw new Error('Out of order page');
      const touched = new Set<string>();
      let skipped = 0;
      for (const raw of page.posts) {
        try {
          const post = commPost.parse(raw);
          if (post.target.channel !== key.channel || post.target.connection !== key.connection) throw new Error('Another channel');
          const id = db.transaction(() => put(post, false, now, routes) ?? answered(post, now))();
          if (id) touched.add(id);
        } catch { skipped++; }
      }
      db.prepare(`INSERT INTO runtime.connector_cursors(source,cursor,updated_at) VALUES(?,?,?)
        ON CONFLICT(source) DO UPDATE SET cursor=excluded.cursor,updated_at=excluded.updated_at,revision=revision+1`)
        .run(current(key).source, page.next, now);
      return { touched: [...touched], skipped };
    }).immediate();
  }
  /** The person answered from the messenger itself: the conversation no longer waits for a reply here. */
  function answered(post: CommPost, now: number) {
    if (!post.self || post.operation || post.kind === 'deleted') return;
    const row = db.prepare<[string,string,string],Thread>(select + ' AND comm_key=? AND comm_state IS NOT NULL').get(owner, mode, keyFor(post));
    if (!row) return;
    const item = read(row);
    if (item.at > post.at || !['analyzing','draft','manual','review','later','failed'].includes(item.status)) return;
    // The reply «Поток» sent comes back from the channel too: its own record already says how it went.
    if (item.posts.some(known => known.self && known.externalId === post.externalId && known.operation)) return;
    set(row, { status: 'info', analysis: { group: 'info', urgent: false, reason: answeredElsewhere } }, now);
    return row.id;
  }
  /** Another account or server behind the same name: its messages start over, the old ones are gone. */
  function forget(key: Key) {
    db.transaction(() => {
      db.prepare('DELETE FROM runtime.connector_cursors WHERE source=?').run(current(key).source);
      const rows = db.prepare<[string,string,string,string],Thread>(select + ' AND source=? AND connection=? AND comm_state IS NOT NULL')
        .all(owner, mode, key.channel, key.connection);
      for (const row of rows) {
        voidPending(row.id, Date.now());
        const { status } = JSON.parse(row.comm_state!) as State;
        if (status !== 'sent' && status !== 'removed' && status !== 'rejected') set(row, { status: 'info' }, Date.now());
      }
    }).immediate();
  }
  function receive(before:CommDetail,raw:CommPost,now=Date.now(),routes?:MessageRoutes) {
    const post=commPost.parse(raw);
    return db.transaction(()=>{
      const item=read(thread(before.id));
      if (item.digest!==before.digest || item.version!==before.version || !access(post.target).enabled ||
          post.self || post.kind==='service' || keyFor(post)!==keyFor(item.posts[0]!) || post.at<=item.at)
        throw new Error('Unexpected response');
      const id=put(post,false,now,routes);
      if (id!==before.id) throw new Error('Duplicate response');
      const row=thread(id);
      const current=read(row);
      const generated = item.status==='draft' && !item.runId && item.analysis?.draft===item.draft &&
        !db.prepare("SELECT 1 FROM runtime.approvals WHERE item_id=? AND decision='edit'").get(item.id);
      if (current.status==='analyzing' || generated && current.status==='review')
        set(row,{status:'info',analysis:{group:'info',urgent:false,reason:'Получен учебный ответ.'}},now);
      return read(thread(id));
    }).immediate();
  }
  function followUp(before:CommDetail,draft?:string,now=Date.now(),actor:'user'|'system'='user') {
    return db.transaction(()=>{
      const row=thread(before.id);
      const item=read(row);
      if (item.digest!==before.digest || !access(item.target).enabled ||
          item.target.channel==='mattermost' && item.target.sender==='bot') throw new Error('Invalid follow-up');
      if (['manual','draft','review','failed'].includes(item.status)) return item;
      if (!['info','sent','rejected'].includes(item.status)) throw new Error('Reply unavailable');
      set(row,draft ? {status:'draft',draft:commText.parse(draft)}:{status:'manual'},now,true);
      db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,'comm.follow',?,?)")
        .run(now,actor,item.id,JSON.stringify([item.version,item.digest]));
      return read(thread(item.id));
    }).immediate();
  }
  function voidPending(id: string, now: number) {
    return db.prepare("UPDATE runtime.comm_outbox SET state='void',updated_at=? WHERE thread_id=? AND state='pending'").run(now,id).changes;
  }
  function decide(raw: CommDecision, permitted: Readable, now = Date.now(), policy?: CommLimits) {
    const command = commDecision.parse(raw);
    return db.transaction(() => {
      const row = thread(command.id);
      const item = read(row);
      const accessNow = access(item.target);
      const { decision } = command;
      if (!permitted(item.target) || !accessNow.enabled || command.version !== item.version ||
          command.digest !== item.digest || !['manual','draft','review','failed'].includes(item.status) && !(
            decision === 'resume' && item.until || decision === 'later' && item.status === 'sent'))
        throw new Error('Stale decision');
      const { analysis, draft, runId } = item;
      const approval = randomUUID();
      let state: State;
      if (decision === 'approve') {
        if (outbox.wait(item.target,policy,now)) throw new Error('Retry later');
        if (!accessNow.allowReply || !draft || !['draft','failed'].includes(item.status)) throw new Error('Review required');
        state = { status: 'queued', operation: randomUUID(), approvedDigest: item.digest, analysis, draft, runId };
      } else if (decision === 'edit') {
        state = { status: 'draft', draft: command.text, analysis: item.status === 'review' ? undefined : analysis, runId };
      } else if (decision === 'later') {
        if (!['draft','manual','sent'].includes(item.status) || command.until <= now || command.until > now + 365*86400000 ||
            item.until || item.runId) throw new Error('Invalid reminder');
        state = item.status === 'sent' ? { ...JSON.parse(row.comm_state!),until:command.until } :
          { status:'later',draft,analysis,until:command.until };
      } else if (decision === 'resume' && item.until) {
        state = item.status === 'sent' ? { ...JSON.parse(row.comm_state!),until:undefined } :
          { status:draft ? 'draft' : 'manual',draft,analysis };
      } else if (decision === 'reject') {
        state = { status: 'rejected', draft, analysis, runId };
      } else throw new Error('Unsupported decision');
      const data = snapshot(item);
      if (commHash(data) !== item.digest) throw new Error('Changed authorization');
      db.prepare(`INSERT INTO runtime.approvals(id,item_id,decision,ts,actor,snapshot,digest,version)
        VALUES(?,?,?,?,'user',?,?,?)`).run(approval,item.id,decision,now,JSON.stringify(data),item.digest,item.version);
      if (decision === 'approve' && state.operation) db.prepare(`INSERT INTO runtime.comm_outbox(operation,thread_id,approval_id,state,created_at,updated_at)
        VALUES(?,?,?,'pending',?,?)`).run(state.operation,item.id,approval,now,now);
      set(row,state,now);
      const saved = read(thread(row.id));
      db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'user',?,?,?)")
        .run(now, 'comm.' + decision, item.id, JSON.stringify([item.version, item.digest, saved.version, saved.digest, state.operation ?? null]));
      return saved;
    }).immediate();
  }
  function wake(permitted: Readable,now: number) {
    return db.transaction(() => {
      const rows = db.prepare<[string,string],Thread>(select +
        " AND comm_state IS NOT NULL AND json_extract(comm_state,'$.until') IS NOT NULL").all(owner,mode);
      let next = Infinity;
      const due: string[] = [];
      for (const row of rows) {
        const item = read(row);
        if (!item.until || !access(item.target).enabled || !permitted(item.target)) continue;
        if (item.until > now) { next = Math.min(next,item.until); continue; }
        if (item.status === 'sent') {
          set(row,{ status:'manual',analysis:{group:'manual',urgent:false,reason:'Вы просили напомнить о продолжении беседы.'} },now);
        } else if (item.status === 'later') {
          set(row,{ status:item.draft ? 'draft' : 'manual',draft:item.draft,analysis:item.analysis },now);
        } else continue;
        due.push(row.id);
        db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'system','comm.reminded',?,?)")
          .run(now,row.id,JSON.stringify([item.version,item.until]));
      }
      return { next,due };
    }).immediate();
  }
  function origin(run: string, step: string) {
    const row = db.prepare<[string,string],{ thread_id: string }>(
      'SELECT thread_id FROM runtime.comm_origins WHERE run_id=? AND step=?').get(runId.parse(run),referenceName.parse(step));
    if (row) return read(thread(row.thread_id));
  }
  function propose(run: string, step: string, raw: CommPost, text: string, now = Date.now()) {
    const post = commPost.parse(raw);
    const draft = commText.parse(text);
    if (post.self || post.kind !== 'service' || !access(post.target).enabled) throw new Error('Not a request');
    return db.transaction(() => {
      const existing = origin(run,step);
      if (existing) {
        if (keyFor(post) !== keyFor(existing.posts[0]!)) throw new Error('Sender changed');
        return existing;
      }
      const id = put(post,true,now);
      if (!id) throw new Error('Duplicate request');
      db.prepare('INSERT INTO runtime.comm_origins(thread_id,run_id,step) VALUES(?,?,?)').run(id,run,step);
      set(thread(id), { status: 'draft', draft, runId: run },now,true);
      return read(thread(id));
    }).immediate();
  }
  /** The outdated draft was never the person's own words: a process may replace it with one for the latest message. */
  function untouched(item:string) {
    const last = db.prepare<[string],{decision:string;state:string|null}>(`SELECT a.decision,o.state FROM runtime.approvals a
      LEFT JOIN runtime.comm_outbox o ON o.approval_id=a.id WHERE a.item_id=? ORDER BY a.ts DESC,a.rowid DESC LIMIT 1`).get(item);
    return !last || last.decision==='reject' || last.decision==='approve' && last.state==='sent';
  }
  function stepDraft(run:string, node:string, step:string, execution:string, event:string, text:string,
    notice?:CommPost, now=Date.now()) {
    const draft = commText.parse(text);
    return db.transaction(()=>{
      const incoming = events.read(event);
      const target = incoming?.post.target;
      if (!incoming || !target || !access(target).enabled || access(target).revision!==incoming.revision)
        throw new Error('Stale incoming message');
      const binding = db.prepare<unknown[],{graph_digest:string}>(`SELECT r.graph_digest FROM runtime.runs r
        JOIN runtime.steps s ON s.run_id=r.id JOIN runtime.event_destinations d ON d.run_id=r.id
        WHERE r.id=? AND r.mode=? AND r.status='waiting' AND r.execution_id=? AND s.node_id=? AND s.id=?
        AND s.status='waiting' AND s.kind='communicate' AND d.event_id=?`)
        .get(runId.parse(run),mode,execution,referenceName.parse(node),runId.parse(step),event);
      if (!binding) throw new Error('Wrong execution');
      const existing = db.prepare<[string,string],{thread:string;id:string}>(`SELECT thread_id AS thread,step_id AS id
        FROM runtime.comm_steps WHERE run_id=? AND node_id=?`).get(run,node);
      if (existing) {
        const item = read(thread(existing.thread));
        if (existing.id!==step || item.runId!==run || (!notice ? existing.thread!==incoming.thread :
            keyFor(notice)!==keyFor(item.posts[0]!))) throw new Error('Changed request');
        return item;
      }
      const source = read(thread(incoming.thread));
      if (commHash(source.posts.findLast(post=>!post.self))!==commHash(incoming.post) || source.runId ||
          !['analyzing','manual','draft','info'].includes(source.status) && !(source.status==='review' && untouched(source.id)) ||
          // The person answered from the messenger itself while the process was preparing its message.
          source.analysis?.reason===answeredElsewhere ||
          db.prepare('SELECT 1 FROM runtime.approvals WHERE item_id=? AND ts>=?').get(source.id,incoming.receivedAt))
        throw new Error('Newer human decision');
      let id:string|undefined=source.id;
      if (notice) {
        const post = commPost.parse(notice);
        if (post.self || post.kind!=='service' || post.target.channel!=='mattermost' || post.target.sender!=='bot')
          throw new Error('Missing notice');
        id = put(post,true,now);
      }
      if (!id) throw new Error('Conflicting notice');
      const row = thread(id);
      const permission = access(read(row).target);
      if (!permission.enabled || !permission.allowReply) throw new Error('Read only');
      set(row,{status:'draft',draft,runId:run},now,true);
      const item = read(thread(id));
      db.prepare(`INSERT INTO runtime.comm_steps(step_id,run_id,node_id,execution_id,graph_digest,event_id,thread_id,snapshot,created_at)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(step,run,node,execution,binding.graph_digest,event,id,item.source,now);
      db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'system','comm.request',?,?)")
        .run(now,id,JSON.stringify([run,node,step,item.version,item.digest]));
      return item;
    }).immediate();
  }
  function stepFor(run:string) {
    return db.prepare<[string,string,string],{id:string;step:string;execution:string;node:string;version:string;event:string;source:string;
      operation:string|null;cursor:number|null;watch:string|null;delivered:number|null}>(
      `SELECT s.thread_id AS id,s.step_id AS step,s.execution_id AS execution,s.node_id AS node,
        s.graph_digest AS version,s.event_id AS event,s.snapshot AS source,
        s.operation,s.reply_cursor AS cursor,s.watch_id AS watch,json_extract(o.receipt,'$.at') AS delivered
        FROM runtime.comm_steps s JOIN runtime.threads t ON s.thread_id=t.id
        LEFT JOIN runtime.comm_outbox o ON o.operation=s.operation AND o.state='confirmed' AND o.thread_id=s.thread_id
        WHERE s.run_id=? AND t.mode=? AND t.owner=? ORDER BY s.rowid DESC LIMIT 1`).get(runId.parse(run),mode,owner);
  }
  function expireSteps(now=Date.now()) {
    return db.transaction(()=>{
      const rows = db.prepare<[string,string],Thread>(select + ` AND json_extract(comm_state,'$.runId') IN (
        SELECT s.run_id FROM runtime.comm_steps s JOIN runtime.runs r ON r.id=s.run_id WHERE r.finished_at IS NOT NULL)
        AND json_extract(comm_state,'$.status') IN ('queued','draft','review','failed')`).all(owner,mode);
      for (const row of rows) {
        const item = read(row);
        if (item.status==='queued' && !voidPending(item.id,now)) continue;
        const bot = item.target.channel==='mattermost' && item.target.sender==='bot';
        set(row,bot ? {status:'rejected',runId:item.runId,draft:item.draft} :
          {status:'review',draft:item.draft,previous:item.previous},now);
      }
      return rows.length;
    }).immediate();
  }
  function nextAnalysis(permitted: Readable) {
    const rows = db.prepare<[string,string], Thread>(select + " AND json_extract(comm_state,'$.status')='analyzing' ORDER BY updated_at,rowid");
    for (const row of rows.iterate(owner,mode)) {
      const item = read(row);
      if (access(item.target).enabled && permitted(item.target)) return item;
    }
  }
  function analyzed(before: CommDetail, raw: CommAnalysis, now = Date.now()) {
    const analysis = commAnalysis.parse(raw);
    return db.transaction(() => {
      const row = thread(before.id);
      const latest = read(row);
      if (latest.status !== 'analyzing' || latest.digest !== before.digest || !access(latest.target).enabled) return false;
      set(row, { status: analysis.group, draft: analysis.draft, analysis }, now,true);
      return true;
    }).immediate();
  }
  function list(input: CommQuery, permitted: Readable) {
    const { channel, before, limit = 50 } = commQuery.parse(input);
    const rows = db.prepare<[string,string],Thread>(select + ' AND comm_state IS NOT NULL ORDER BY updated_at DESC,rowid DESC').all(owner, mode);
    let pending = 0;
    const counts = { mattermost: 0, mail: 0, telegram: 0 };
    const items = [];
    let include = !before;
    for (const row of rows) {
      const current = read(row);
      if (!permitted(current.target)) continue;
      counts[current.channel]++;
      if (needsReply(current.status)) pending++;
      if (channel && channel !== current.channel) continue;
      if (!include) { include = before === row.id; continue; }
      if (items.length <= limit) {
        const fields = Object.keys(commRow.shape).map(key => [key, current[key as keyof CommDetail]]);
        items.push(commRow.parse(Object.fromEntries(fields)));
      }
    }
    if (!include) throw new Error('Invalid conversation cursor');
    return commList.parse({ counts, pending, rows: items.slice(0,limit), next: items.length > limit ? items[limit - 1]!.id : null });
  }
  const outbox = communicationOutbox(db, owner, mode, {
      access, get: id => read(thread(id)), update: (id, state, now) => set(thread(id), state, now),
      echo: (post, now) => { put(commPost.parse(post), false, now); },
    });
  return {
    history(id:string) {
      const item=read(thread(id));
      if (!access(item.target).enabled) throw new Error('No access');
      return conversationHistory(db,mode,owner,id);
    },
    editProof(id:string,decision:string) {
      const current=read(thread(id));
      const grant=access(current.target);
      if (!grant.enabled || current.status==='removed' || current.service) return false;
      const row=db.prepare<[string,string],{snapshot:string;digest:string}>(`SELECT snapshot,digest FROM runtime.approvals
          WHERE item_id=? AND id=? AND decision='edit' AND actor='user'`).get(id,runId.parse(decision));
      if (!row) return false;
      const data=JSON.parse(row.snapshot);
      if (commHash(data)!==row.digest || data[0]!==owner || data[1]!==mode || data[2]!==grant.revision ||
          data[3]?.id!==current.id) return false;
      // An outbound echo does not invalidate the preceding correction.
      const incoming=(posts:CommPost[])=>commHash(posts.filter(p=>!p.self));
      return incoming(data[3].posts)===incoming(current.posts);
    },
    receive,followUp,stepDraft,stepFor,expireSteps,events, outbox, policy, wake, access, registered, suggest, synced, rebuilding: (key: Key) => current(key).rebuilding, lastSync: (key: Key) => current(key).at, position, append, forget, configure, origin, propose, decide, ingest, nextAnalysis, analyzed, list, get: (id: string) => read(thread(id)), cursor,
  };
}
