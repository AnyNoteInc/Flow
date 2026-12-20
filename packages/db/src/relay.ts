import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import type Database from 'better-sqlite3';
import { relayConsumer, relayPage, routedEvent, type RelayPage, type RoutedEvent } from '@flow/shared';
import { checkDirectory, migrationPlan, openFile, type DatabaseOptions } from './migrate.js';

type Row = { sequence: number; id: string; received_at: number; event: string };
export type AppendResult = { sequence: number; duplicate: boolean };

// The relay is a separate server process, and this queue is its only database.
// A sequence is never reused (AUTOINCREMENT), so a cursor stays meaningful after pruning.
export function openRelayQueue(file: string, options: DatabaseOptions & { consumers: string[]; now?: () => number }) {
  const now = options.now ?? Date.now;
  const consumers = new Set(options.consumers.map(item => relayConsumer.parse(item)));
  if (!consumers.size) throw new Error('No relay consumers');
  checkDirectory(dirname(file));
  const db: Database.Database = openFile(file, options.nativeBinding);
  try {
    const plan = migrationPlan(db, options.migrationsFolder);
    if (plan.pending) plan.apply();
  } catch (error) {
    db.close();
    throw error;
  }
  // A new consumer starts at the current end: it never replays history into personal processes.
  const register = db.prepare('INSERT INTO relay_consumers (consumer, acked, updated_at) VALUES (?, ?, ?) ON CONFLICT (consumer) DO NOTHING');

  const insert = db.prepare<[string, string, string, number, string]>(
    'INSERT INTO relay_events (id, source, dedupe, received_at, event) VALUES (?, ?, ?, ?, ?)');
  const existing = db.prepare<[string], { sequence: number }>('SELECT sequence FROM relay_events WHERE dedupe = ?');
  const latestRow = db.prepare<[], { latest: number | null }>('SELECT max(sequence) AS latest FROM relay_events');
  const counter = db.prepare<[], { seq: number } | undefined>("SELECT seq FROM sqlite_sequence WHERE name = 'relay_events'");
  const acked = db.prepare<[string], { acked: number }>('SELECT acked FROM relay_consumers WHERE consumer = ?');
  const after = db.prepare<[number, number], Row>(
    'SELECT sequence, id, received_at, event FROM relay_events WHERE sequence > ? ORDER BY sequence LIMIT ?');
  const advance = db.prepare<[number, number, string, number]>(
    'UPDATE relay_consumers SET acked = ?, updated_at = ? WHERE consumer = ? AND acked < ?');
  const oldest = db.prepare<[number], { sequence: number | null }>('SELECT max(sequence) AS sequence FROM relay_events WHERE received_at < ?');
  const prune = db.prepare<[number]>('DELETE FROM relay_events WHERE sequence <= ?');
  const meta = db.prepare<[string], { value: number }>('SELECT value FROM relay_meta WHERE name = ?');
  const setMeta = db.prepare<[string, number]>(
    'INSERT INTO relay_meta (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = max(value, excluded.value)');
  const force = db.prepare<[number, number, string]>('UPDATE relay_consumers SET acked = ?, updated_at = ? WHERE consumer = ?');
  /** Every event up to this sequence was removed by age, acknowledged or not. */
  const prunedThrough = () => meta.get('pruned')?.value ?? 0;

  // A consumer removed from the configuration is revoked: its cursor must not hold back pruning.
  const listed = db.prepare<[], { consumer: string }>('SELECT consumer FROM relay_consumers');
  const revoke = db.prepare<[string]>('DELETE FROM relay_consumers WHERE consumer = ?');
  db.transaction(() => {
    for (const { consumer } of listed.all()) if (!consumers.has(consumer)) revoke.run(consumer);
    for (const consumer of consumers) register.run(consumer, latest(), now());
  })();

  function known(consumer: string) {
    if (!consumers.has(consumer)) throw new Error('Unknown relay consumer');
    return acked.get(consumer)!.acked;
  }
  /** The highest sequence ever issued, including pruned events. */
  function latest() {
    return Math.max(counter.get()?.seq ?? 0, latestRow.get()?.latest ?? 0);
  }

  return {
    latest,
    /**
     * Stores a verified event once. Redelivery of the same webhook (same source and
     * event key, which already carries the external id, fingerprint and window) is a no-op.
     */
    append(input: RoutedEvent): AppendResult {
      const event = routedEvent.parse(input);
      const dedupe = event.source + '\u0000' + event.key;
      return db.transaction(() => {
        // Check first: an ignored conflicting insert would still consume a sequence number.
        const found = existing.get(dedupe);
        if (found) return { sequence: found.sequence, duplicate: true };
        const result = insert.run(randomUUID(), event.source, dedupe, now(), JSON.stringify(event));
        return { sequence: Number(result.lastInsertRowid), duplicate: false };
      }).immediate();
    },
    /**
     * Events after the later of the request cursor and the acknowledged cursor: acknowledged events never return.
     * A consumer that fell behind the retention period is moved past the removed events and told about the gap.
     */
    read(consumer: string, cursor: number, limit: number): RelayPage {
      let start = Math.max(cursor, known(consumer));
      const removed = prunedThrough();
      const gap = start < removed;
      if (gap) {
        force.run(removed, now(), consumer);
        start = removed;
      }
      const rows = after.all(start, limit + 1);
      const events = rows.slice(0, limit).map(row => ({
        sequence: row.sequence, id: row.id, receivedAt: new Date(row.received_at).toISOString(), event: JSON.parse(row.event),
      }));
      return relayPage.parse({ events, next: events.at(-1)?.sequence ?? start, more: rows.length > limit, ...(gap && { gap: true }) });
    },
    acknowledged: known,
    /** Moves the cursor forward only. A cursor beyond the newest issued event is a client error. */
    ack(consumer: string, through: number) {
      known(consumer);
      if (!Number.isSafeInteger(through) || through < 1 || through > latest()) throw new Error('Cursor beyond the queue');
      advance.run(through, now(), consumer, through);
      return known(consumer);
    },
    /**
     * Removes events older than the retention period, acknowledged or not: a stalled consumer
     * cannot make the queue grow without bound. Consumers behind the cut see a gap on their next read.
     */
    prune(retentionDays: number) {
      // One day more than the retention: the relay accepts event times up to a day ahead, so a
      // replayed signed body must still meet its dedupe key until it is too old to pass (S5-14).
      const through = oldest.get(now() - (retentionDays + 1) * 86_400_000)?.sequence;
      if (!through) return 0;
      return db.transaction(() => {
        setMeta.run('pruned', through);
        return prune.run(through).changes;
      }).immediate();
    },
    close() { db.close(); },
  };
}
export type RelayQueue = ReturnType<typeof openRelayQueue>;
