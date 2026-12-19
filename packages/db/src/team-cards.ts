import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { teamInboxItem, teamInboxPage, type TeamInboxItem, type TeamInboxPage } from '@flow/shared';

const uuid = teamInboxItem.shape.server;

type Row = { item: string };
export class TeamCursorChanged extends Error {}

/**
 * The digest of a card: the snapshot the person sees, in schema order. It is an unkeyed hash that
 * names the shown version in a decision; authenticity comes from TLS and the device token.
 */
export function teamCardDigest(item: Omit<TeamInboxItem, 'digest' | 'location' | 'server' | 'sequence'>) {
  const { id, runId, title, createdAt, version, status, content } = item;
  return createHash('sha256').update(JSON.stringify({ id, runId, title, createdAt, version, status, content })).digest('hex');
}

// The IPC answer holds at most 500 cards (`team.cards`).
export const shownPending = 400;
const shownDecided = 100;
const keptDecided = 500;
function statements(flow: Database.Database) {
  return {
    cursor: flow.prepare<[string], number>('SELECT sequence FROM runtime.team_card_cursors WHERE server = ?').pluck(),
    insertCursor: flow.prepare<[string, number, number]>(
      'INSERT OR IGNORE INTO runtime.team_card_cursors (server, sequence, updated_at) VALUES (?, ?, ?)'),
    moveCursor: flow.prepare<[number, number, string, number]>(
      'UPDATE runtime.team_card_cursors SET sequence = ?, updated_at = ? WHERE server = ? AND sequence = ?'),
    upsert: flow.prepare(`INSERT INTO runtime.team_cards (server, id, sequence, status, version, item, received_at)
      VALUES (@server, @id, @sequence, @status, @version, @item, @at)
      ON CONFLICT (server, id) DO UPDATE SET sequence = excluded.sequence, status = excluded.status, version = excluded.version,
        item = excluded.item, received_at = excluded.received_at
      WHERE excluded.sequence > team_cards.sequence AND excluded.version >= team_cards.version`),
    byId: flow.prepare<[string, string], Row>('SELECT item FROM runtime.team_cards WHERE server = ? AND id = ?'),
    // What the renderer sees: every pending card up to the limit and the latest decided ones.
    all: flow.prepare<[string, string], Row>(`SELECT item FROM (
        SELECT item, sequence FROM (SELECT item, sequence FROM runtime.team_cards WHERE server = ? AND status = 'pending'
          ORDER BY sequence DESC LIMIT ${shownPending})
        UNION ALL
        SELECT item, sequence FROM (SELECT item, sequence FROM runtime.team_cards WHERE server = ? AND status != 'pending'
          ORDER BY sequence DESC LIMIT ${shownDecided})
      ) ORDER BY sequence`),
    // Decided cards are history: the desktop keeps the latest ones, the server keeps the audit.
    prune: flow.prepare<[string, string]>(`DELETE FROM runtime.team_cards WHERE server = ? AND status != 'pending' AND sequence <
      (SELECT sequence FROM runtime.team_cards WHERE server = ? AND status != 'pending' ORDER BY sequence DESC LIMIT 1 OFFSET ${keptDecided - 1})`),
    audit: flow.prepare('INSERT INTO runtime.audit_log (ts, actor, action, target, fields) VALUES (?, ?, ?, ?, ?)'),
  };
}

/**
 * Team cards on the desktop (S5-08). A page and the cursor after it commit together, and a
 * card is replaced only by a newer sequence, so a page received twice changes nothing.
 */
export function teamCards(flow: Database.Database) {
  // Older profiles in migration tests open storage before 0034: prepare on first use.
  let prepared: ReturnType<typeof statements> | undefined;
  const sql = () => prepared ??= statements(flow);

  const read = (row: Row | undefined) => row && teamInboxItem.parse(JSON.parse(row.item));
  /** A card is stored only when it names this server and its digest matches its content. */
  function check(server: string, item: TeamInboxItem) {
    if (item.server !== server || teamCardDigest(item) !== item.digest) throw new Error('Invalid team card');
  }
  function store(server: string, item: TeamInboxItem, at: number) {
    return sql().upsert.run({ server, id: item.id, sequence: item.sequence, status: item.status, version: item.version,
      item: JSON.stringify(item), at }).changes > 0;
  }

  return {
    cursor: (server: string) => sql().cursor.get(uuid.parse(server)) ?? 0,
    /**
     * Stores one page received after `after` and moves the cursor to its end. Another writer
     * that moved the cursor first makes this page stale; nothing is written then.
     */
    accept(server: string, after: number, input: TeamInboxPage, now = Date.now()): TeamInboxItem[] {
      uuid.parse(server);
      const page = teamInboxPage.parse(input);
      if (page.next < after || (page.items.length && page.items[0]!.sequence <= after)) throw new Error('Invalid team page');
      for (const item of page.items) check(server, item);
      return flow.transaction(() => {
        const current = sql().cursor.get(server);
        if ((current ?? 0) !== after) throw new TeamCursorChanged();
        if (current === undefined) sql().insertCursor.run(server, 0, now);
        if (page.next !== after && !sql().moveCursor.run(page.next, now, server, after).changes) throw new TeamCursorChanged();
        const stored = page.items.filter(item => store(server, item, now));
        sql().prune.run(server, server);
        return stored;
      }).immediate();
    },
    /** The card the server returned after a decision; it never replaces a newer copy. */
    decided(server: string, input: TeamInboxItem, decision: 'approve' | 'reject', now = Date.now()) {
      uuid.parse(server);
      const item = teamInboxItem.parse(input);
      check(server, item);
      return flow.transaction(() => {
        const changed = store(server, item, now);
        sql().audit.run(now, 'user', 'team.inbox.decided', item.id, JSON.stringify([server, decision, item.version]));
        return changed;
      }).immediate();
    },
    get: (server: string, id: string) => read(sql().byId.get(server, id)),
    /** One damaged row never hides the other cards. */
    list: (server: string) => sql().all.all(server, server).flatMap(row => { try { return [read(row)!]; } catch { return []; } }),
  };
}
export type TeamCards = ReturnType<typeof teamCards>;
