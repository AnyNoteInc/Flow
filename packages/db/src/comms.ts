import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  commAccess, type CommAccess, commAnalysis, type CommAnalysis, commBatch, commChannel, commDetail, commList, commPost, commQuery, commRow, commThreadKey,
  digest, needsReply, referenceName, runId,
  type CommBatch, type CommChannel, type CommDetail, type CommPost, type CommQuery, type ExecutionMode,
} from '@flow/shared';

export const commHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
type Key = { channel: CommChannel; connection: string };
type Thread = { id: string; comm_key: string; comm_version: number; comm_state: string | null };
type State = Pick<CommDetail, 'status' | 'analysis' | 'draft' | 'operation' | 'approvedDigest' | 'receipt' | 'until' | 'runId'>;
type Stored = { id: string; thread_id: string; comm_revision: number; content: string };
type Readable = (target: CommPost['target']) => boolean;
const decode = (item: Stored) => commPost.parse(JSON.parse(item.content));

export function correspondence(db: Database.Database, mode: ExecutionMode, identity: string) {
  const owner = digest.parse(identity);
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
      db.prepare('INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,?,?,?)')
        .run(Date.now(), 'user', 'comm.access', connector(input), JSON.stringify([channel, connection, enabled, allowReply]));
    }).immediate();
  }
  function thread(id: string) {
    const row = db.prepare<[string,string,string],Thread>(select + ' AND id=?').get(owner, mode, runId.parse(id));
    if (!row) throw new Error('Unknown conversation');
    return row;
  }
  function read(row: Thread): CommDetail {
    if (!row.comm_state) throw new Error('No inbound message');
    const state: State = JSON.parse(row.comm_state);
    const posts = db.prepare<[string,string],Stored>(`SELECT * FROM (
      SELECT * FROM (SELECT rowid AS seq,* FROM runtime.messages WHERE thread_id=? AND comm_key IS NOT NULL
        ORDER BY ts DESC,rowid DESC LIMIT 49)
      UNION SELECT * FROM (SELECT rowid AS seq,* FROM runtime.messages WHERE thread_id=? AND role='incoming'
        ORDER BY ts DESC,rowid DESC LIMIT 1)
    ) ORDER BY ts,seq`).all(row.id,row.id).map(decode);
    const latest = posts.findLast(p => !p.self);
    if (!latest || posts.some(p => keyFor(p) !== row.comm_key)) throw new Error('Changed conversation');
    const { target, author, subject, at, text } = latest;
    const source = commHash(posts);
    const value = {
      ...state, id: row.id, version: row.comm_version, channel: target.channel, subject, author, at,
      excerpt: text.slice(0, 240).trimEnd(), urgent: state.analysis?.urgent ?? false, target, posts, source,
    };
    return commDetail.parse({ ...value, digest: commHash([owner, mode, access(target).revision, value]) });
  }
  function set(row: Thread, state: State, now: number) {
    const updated = db.prepare(`UPDATE runtime.threads SET comm_version=comm_version+1, comm_state=?, updated_at=?
      WHERE ${owned} AND id=? AND comm_version=?`).run(JSON.stringify(state), now, owner, mode, row.id, row.comm_version);
    if (!updated.changes) throw new Error('Stale conversation');
  }
  function current(key: Key) {
    const source = 'comm:' + commHash([owner, mode, commChannel.parse(key.channel), referenceName.parse(key.connection)]);
    const row = db.prepare<[string],{ cursor: string; comm_last: string }>(
      'SELECT cursor,comm_last FROM runtime.connector_cursors WHERE source=?').get(source);
    return { source, after: Number(row?.cursor ?? 0), last: row?.comm_last };
  }
  function put(post: CommPost, baseline: boolean, now: number) {
    const { channel, connection } = post.target;
    const key = keyFor(post);
    const scope = channel === 'telegram' ? post.target.chat : channel === 'mattermost' ? post.target.room : '';
    const messageKey = commHash([mode, owner, channel, connection, scope, post.externalId]);
    const old = db.prepare<[string],Stored>('SELECT * FROM runtime.messages WHERE comm_key=?').get(messageKey);
    const content = JSON.stringify(post);
    if (old) {
      if (old.comm_revision > post.revision) return;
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
      const id = randomUUID();
      db.prepare(`INSERT INTO runtime.threads(id,owner,mode,source,connection,created_at,updated_at,comm_key)
        VALUES(?,?,?,?,?,?,?,?)`).run(id, owner, mode, channel, connection, now, now, key);
      row = thread(id);
    }
    if (old && row.id !== old.thread_id) throw new Error('Message binding changed');
    const mid = old?.id ?? randomUUID();
    db.prepare(`INSERT INTO runtime.messages(id,thread_id,role,ts,content,comm_key,comm_revision)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET content=excluded.content,comm_revision=excluded.comm_revision,
      ts=excluded.ts WHERE messages.comm_key=excluded.comm_key AND messages.thread_id=excluded.thread_id`)
      .run(mid, row.id, post.self ? 'self' : 'incoming', post.at, content, messageKey, post.revision);
    if (post.self) return;
    const previous: State | null = row.comm_state && JSON.parse(row.comm_state);
    const last = decode(db.prepare<[string], Stored>(`SELECT * FROM runtime.messages
      WHERE thread_id=? AND role='incoming' ORDER BY ts DESC,rowid DESC LIMIT 1`).get(row.id)!);
    const removed = last.kind === 'deleted';
    const preserve = previous?.draft && ['draft','review','later','manual','queued','unknown','failed'].includes(previous.status);
    const state: State = removed ? { status: 'removed' }
      : preserve ? { status: 'review', draft: previous.draft, runId: previous.runId }
      : baseline ? { status: 'info' }
      : { status: last.kind === 'manual' ? 'manual' : 'analyzing' };
    set(row, state, now);
    // Routing and watches consume this durable reference independently of analysis.
    if (!baseline && !old && post.kind !== 'deleted') {
      db.prepare(`INSERT INTO runtime.comm_incoming(id,thread_id,message_id,revision,at) VALUES(?,?,?,?,?)`)
        .run(randomUUID(), row.id, mid, post.revision, now);
    }
    return row.id;
  }
  function ingest(raw: CommBatch, now = Date.now()) {
    const batch = commBatch.parse(raw);
    const stamp = commHash([batch.after, batch.next, batch.baseline, batch.posts]);
    return db.transaction(() => {
      const { source, after, last } = current(batch);
      if (after === batch.next && stamp === last) return [];
      if (batch.after !== after || (after === 0) !== batch.baseline) throw new Error('Out of order batch');
      const touched = new Set<string>();
      for (const post of batch.posts) {
        const id = put(post, batch.baseline, now);
        if (id) touched.add(id);
      }
      db.prepare(`INSERT INTO runtime.connector_cursors(source,cursor,updated_at,comm_last) VALUES(?,?,?,?)
        ON CONFLICT(source) DO UPDATE SET cursor=excluded.cursor, updated_at=excluded.updated_at,
        comm_last=excluded.comm_last, revision=revision+1`).run(source, String(batch.next), now, stamp);
      return [...touched];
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
      set(row, { status: analysis.group, draft: analysis.draft, analysis }, now);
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
  return {
    access, configure, ingest, nextAnalysis, analyzed, list, get: (id: string) => read(thread(id)), cursor: (key: Key) => current(key).after,
  };
}
