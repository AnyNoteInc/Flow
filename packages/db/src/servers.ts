import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { digest, serverAliasRecord, serverMemory, sourceKey, type ServerAliasRecord, type ServerMemory, type SourceRef } from '@flow/shared';
import { withdrawAllowed } from './tool-actions.js';

type Row = { digest: string; status: string; revision: number; inventory: string | null; trusted: string | null };
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const empty = () => serverMemory.parse({});

/**
 * MCP servers of one account (S8-06). The person confirms a declaration, not a file: `trust` keeps the digest they agreed to,
 * `config_index` keeps whether the server is on. A change of the declaration therefore closes it and its way back opens it.
 * An older version kept other rows under other keys; they stay as they are. A removed server leaves a row with its short name,
 * so that processes never find another server under it.
 */
export function serverRecords(db: Database.Database, mode: string, account: string) {
  const origin = 'trust/server/' + hash(mode + '/' + digest.parse(account)) + '/';
  const key = (path: string) => origin + sourceKey.parse(path);
  const select = db.prepare<[string, string], Row>(`SELECT c.digest,c.status,c.revision,c.inventory,t.digest AS trusted
    FROM config_index c LEFT JOIN trust t ON t.path=c.path WHERE c.origin=? AND c.path=?`);
  const audit = (action: string, path: string, fields: unknown[]) => db.prepare(
    "INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'user',?,?,?)").run(Date.now(), 'mcp.' + action, hash(key(path)), JSON.stringify(fields));

  const parsed = (row: { inventory: string | null }) => { try { return JSON.parse(row.inventory ?? '{}') as { alias?: unknown }; } catch { return {}; } };
  /** Kept apart from the rest, so that no other version can lose it. */
  const named = (row: { inventory: string | null } | undefined) => row && serverAliasRecord.safeParse(parsed(row).alias).data;
  const inventory = (memory: Partial<ServerMemory>, alias: ServerAliasRecord | undefined) => JSON.stringify({ ...serverMemory.parse(memory), ...(alias && { alias }) });

  function read(path: string) {
    const row = select.get(origin, key(path));
    if (!row || row.status === 'removed') return;
    let memory: ServerMemory;
    // Written by another version: the server answers again when it is needed.
    try { const saved = parsed(row); delete saved.alias; memory = serverMemory.parse(saved); } catch { memory = empty(); }
    return { revision: row.revision, digest: row.digest, memory, off: row.status === 'off',
      confirmed: row.trusted === row.digest, changed: row.trusted !== null && row.trusted !== row.digest };
  }
  /** The declarations as they are now. A file that is gone for a while keeps its record. */
  function observe(items: { path: string; digest: string }[]) {
    const news = items.filter(item => read(item.path)?.digest !== digest.parse(item.digest));
    if (!news.length) return;
    db.transaction(() => {
      for (const item of news) {
        const old = select.get(origin, key(item.path)), known = read(item.path);
        withdrawAllowed(db, account, mode, item.path);
        // Processes may already work with a server the person agreed to, or with one that was here before.
        const replaced = known ? known.memory.replaced || known.confirmed || known.changed : !!old && old.digest !== item.digest;
        // Its tools belonged to another address or command. A saved key is bound to its destination by its name.
        db.prepare(`INSERT INTO config_index(path,origin,digest,status,revision,inventory) VALUES(?,?,?,'pending',1,?)
          ON CONFLICT(path) DO UPDATE SET digest=excluded.digest,revision=config_index.revision+1,inventory=excluded.inventory,
          status=CASE config_index.status WHEN 'removed' THEN excluded.status ELSE config_index.status END`)
          .run(key(item.path), origin, item.digest, inventory({ keys: known?.memory.keys ?? {}, program: known?.memory.program, replaced }, named(old)));
      }
    }).immediate();
  }
  function change(ref: SourceRef, action: string, run: () => void) {
    db.transaction(() => {
      const row = read(ref.path);
      if (!row || row.digest !== ref.digest || row.revision !== ref.revision) throw new Error('Outdated server');
      run();
      audit(action, ref.path, [ref.digest, ref.revision]);
    }).immediate();
  }
  const trust = (path: string, value: string) => db.prepare(`INSERT INTO trust(path,digest,approved_at) VALUES(?,?,?)
    ON CONFLICT(path) DO UPDATE SET digest=excluded.digest,approved_at=excluded.approved_at`).run(key(path), value, Date.now());
  const status = (path: string, value: 'on' | 'off') => db.prepare('UPDATE config_index SET status=?,revision=revision+1 WHERE path=?').run(value, key(path));
  function put(path: string, value: string, change: Partial<ServerMemory>) {
    const row = select.get(origin, key(path)), known = read(path);
    if (!row || known?.digest !== value) return;
    db.prepare('UPDATE config_index SET inventory=? WHERE path=? AND digest=?').run(inventory({ ...known.memory, ...change }, named(row)), key(path), value);
  }
  return {
    read, observe,
    /** The person agreed to exactly this declaration, and to the program found for it. */
    confirm: (ref: SourceRef, program?: string) => { change(ref, 'connect', () => {
      trust(ref.path, ref.digest);
      status(ref.path, 'on');
      put(ref.path, ref.digest, { program, replaced: false });
    }); },
    /**
     * The short name of the server in this file: chosen once, then the same through every change, restart and removal. `pick` hears
     * the names that belong to others. A removed server gives its name back only to one of the same title.
     */
    alias(path: string, { layer, title }: Pick<ServerAliasRecord, 'layer' | 'title'>, pick: (taken: ReadonlySet<string>) => string) {
      const own = named(select.get(origin, key(path)));
      if (own?.layer === layer && own.title === title && !own.removed) return own.name;
      return db.transaction(() => {
        const row = select.get(origin, key(path))!, old = named(row);
        const stays = old?.layer === layer && (!old.removed || old.title === title);
        const former = old && !stays ? [...old.former, old.name].slice(-64) : old?.former ?? [];
        const others = db.prepare<[string, string], { inventory: string | null }>('SELECT inventory FROM config_index WHERE origin=? AND path<>?').all(origin, key(path))
          .flatMap(item => { const found = named(item); return found?.layer === layer ? [found.name, ...found.former] : []; });
        const name = stays ? old.name : pick(new Set([...others, ...former]));
        db.prepare('UPDATE config_index SET inventory=? WHERE path=?').run(JSON.stringify({ ...parsed(row), alias: serverAliasRecord.parse({ name, layer, title, former }) }), key(path));
        return name;
      }).immediate();
    },
    disable: (ref: SourceRef) => { change(ref, 'disable', () => { status(ref.path, 'off'); }); },
    /** Flow itself wrote the place for a key into the file: the agreement goes over to the new text. */
    carry: (ref: SourceRef, next: string) => { change(ref, 'key', () => {
      const confirmed = read(ref.path)!.confirmed;
      db.prepare('UPDATE config_index SET digest=?,revision=revision+1 WHERE path=?').run(digest.parse(next), key(ref.path));
      if (confirmed) trust(ref.path, next);
    }); },
    /** Facts about a server change nothing of what the person agreed to, so its version stays. */
    remember(path: string, value: string, update: (memory: ServerMemory) => Partial<ServerMemory>) {
      const row = read(path);
      if (row) put(path, value, update(row.memory));
    },
    forget(path: string) {
      db.transaction(() => {
        const alias = named(select.get(origin, key(path)));
        db.prepare('DELETE FROM trust WHERE path=?').run(key(path));
        db.prepare("UPDATE config_index SET status='removed',revision=revision+1,inventory=? WHERE path=?")
          .run(inventory({}, alias && { ...alias, removed: true }), key(path));
        withdrawAllowed(db, account, mode, path);
        audit('remove', path, []);
      }).immediate();
    },
  };
}
export type ServerRecords = ReturnType<typeof serverRecords>;
