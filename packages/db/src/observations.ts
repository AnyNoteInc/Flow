import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  observationDefinition, observationHit, observationPlace, observationReading, observationTrouble, observationView, observedFacts, runId, subjectLink,
  shownSubject, subjectText, watchOwner, type ExecutionMode, type ObservationDefinition, type ObservationHit, type ObservationPlace, type ObservationReading,
  type ObservationTrouble, type ObservationView, type ObservedFacts, type Reading, type WatchRef,
} from '@flow/shared';

type Row = {
  id: string; owner: string; definition: string; updated_at: number | null; next_at: number | null; failures: number | null; error: string | null;
  holds: number | null; cursor: string | null; position: number | null; fingerprint: string | null;
};
interface Kept { id: string; seq: number; at: number; fingerprint: string; title: string; facts: string; text: string | null; outcome: string }
/** An observation as the core works with it: the definition, what only the core knows and what was read last. */
export interface ObservationWork {
  owner: string; item: ObservationDefinition; place: ObservationPlace; tag?: string; failures: number; error: ObservationTrouble | null;
  /** When it was to be read; null while it waits for nothing. */
  nextAt: number | null;
  before?: { fingerprint: string; holds: boolean | null; title: string; facts: ObservedFacts; text: string | null };
}
/** A change that waits for the answer of Codex. */
export interface ObservationQuestion { owner: string; item: ObservationDefinition; seq: number; title: string; facts: ObservedFacts; before: string; now: string }
export interface Judgement { outcome: 'base' | 'same' | 'changed' | 'match' | 'ask'; fingerprint: string; holds: boolean | null; summary: string }
export type FoundHit = { owner: string; hit: ObservationHit };

const select = `SELECT w.id,w.owner,w.definition,s.updated_at,s.next_at,s.failures,s.error,s.holds,s.cursor,s.position,s.fingerprint
  FROM watches w LEFT JOIN runtime.watch_state s ON w.id=s.watch_id
  WHERE w.mode=? AND json_extract(w.definition,'$.version')=2`;
const waiting = ` AND json_extract(w.definition,'$.status')='waiting'`;
const keptReadings = 20;
function work(row: Row): Omit<ObservationWork, 'before'> | undefined {
  const { place, ...raw } = JSON.parse(row.definition) as Record<string, unknown>;
  const item = observationDefinition.safeParse(raw), known = observationPlace.safeParse(place ?? {});
  if (!item.success || !known.success) return undefined;
  return { owner: row.owner, item: item.data, place: known.data, failures: row.failures ?? 0, error: observationTrouble.safeParse(row.error).data ?? null,
    nextAt: row.next_at, ...(row.cursor && { tag: row.cursor }) };
}

/** Observations of anything (S8-10). They share the tables of the training ones; `version` 2 of the definition tells them apart. */
export function observationStore(db: Database.Database, mode: ExecutionMode, notify: (hit: ObservationHit) => void) {
  function lookup(owner: string, id: string) {
    const row = db.prepare<[string, string, string], Row>(select + ' AND w.owner=? AND w.id=?').get(mode, watchOwner.parse(owner), runId.parse(id));
    const found = row && work(row);
    if (!found) throw new Error('Unknown observation');
    return { ...found, row: row! };
  }
  const has = (owner: string, id: string) =>
    !!db.prepare(select + ' AND w.owner=? AND w.id=?').get(mode, watchOwner.parse(owner), runId.parse(id));
  const latest = (id: string) => db.prepare<[string], Kept>('SELECT id,seq,at,fingerprint,title,facts,text,outcome FROM runtime.watch_readings WHERE watch_id=? ORDER BY seq DESC LIMIT 1').get(id);
  const factsOf = (kept: Kept) => observedFacts.safeParse(JSON.parse(kept.facts)).data ?? {};
  function view(row: Row): ObservationView | undefined {
    const found = work(row);
    if (!found) return undefined;
    const kept = latest(found.item.id), facts = kept && factsOf(kept);
    const rule = found.item.rule;
    const fact = rule.kind === 'status' || rule.kind === 'changed' ? rule.fact : undefined;
    const value = facts && (facts[fact ?? 'state'] ?? facts.status ?? facts.checks ?? facts.last ?? facts.highest);
    const live = found.item.status === 'waiting';
    return observationView.parse({ ...found.item, error: found.error, nextAt: live && row.next_at ? new Date(row.next_at).toISOString() : null,
      checkedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
      last: kept ? { title: kept.title, at: new Date(kept.at).toISOString(), ...(value !== undefined && { value: String(value) }) } : null });
  }
  function get(owner: string, id: string) {
    const found = view(lookup(owner, id).row);
    if (!found) throw new Error('Unknown observation');
    return found;
  }
  function list(owner: string) {
    return db.prepare<[string, string], Row>(select + ' AND w.owner=? ORDER BY w.rowid DESC').all(mode, watchOwner.parse(owner))
      .flatMap(row => { try { return view(row) ?? []; } catch { return []; } });
  }
  function audit(actor: string, event: string, id: string, now: number, fields: unknown[]) {
    db.prepare('INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,?,?,?)').run(now, actor, 'watch.' + event, id, JSON.stringify(fields));
  }
  const save = (item: ObservationDefinition, place: ObservationPlace) => JSON.stringify({ ...observationDefinition.parse(item), place });
  function write(item: ObservationDefinition, place: ObservationPlace) {
    db.prepare('UPDATE watches SET definition=?,expires_at=? WHERE id=? AND mode=?').run(save(item, place), Date.parse(item.expiresAt), item.id, mode);
    if (item.status !== 'waiting') db.prepare('UPDATE runtime.watch_state SET next_at=NULL WHERE watch_id=?').run(item.id);
  }
  function create(owner: string, raw: ObservationDefinition, place: ObservationPlace, limit: number, now: number): ObservationView | undefined {
    const item = observationDefinition.parse(raw);
    return db.transaction(() => {
      // Both kinds count together: the person sees one list with one limit.
      const count = db.prepare(`SELECT count(*) FROM watches w WHERE w.mode=? AND w.owner=? AND w.definition IS NOT NULL` + waiting).pluck().get(mode, watchOwner.parse(owner));
      if (Number(count) >= limit) return undefined;
      db.prepare('INSERT INTO watches(id,owner,mode,source,target,expires_at,definition) VALUES(?,?,?,?,?,?,?)')
        .run(item.id, owner, mode, item.subject.kind, subjectText(item.subject).slice(0, 300), Date.parse(item.expiresAt), save(item, observationPlace.parse(place)));
      db.prepare('INSERT OR REPLACE INTO runtime.watch_state(watch_id,updated_at,next_at) VALUES(?,0,?)').run(item.id, now);
      audit(item.creator, 'created', item.id, now, [item.subject.kind, item.revision]);
      return get(owner, item.id);
    }).immediate();
  }
  /** `undefined` when it is not the version the person saw or it waits no more. */
  function revise(owner: string, ref: WatchRef, patch: Partial<ObservationDefinition>, now: number): ObservationView | undefined {
    return db.transaction(() => {
      const { item: current, place } = lookup(owner, ref.id);
      if (current.status !== 'waiting' || current.revision !== ref.revision) return undefined;
      const item = observationDefinition.parse({ ...current, ...patch, revision: current.revision + 1 });
      if (item.status === 'waiting' && Date.parse(item.expiresAt) <= now) return undefined;
      write(item, place);
      if (item.status === 'waiting') {
        // Another condition starts from its own first reading; what waited for an answer about the old one is dropped.
        if (JSON.stringify(item.rule) !== JSON.stringify(current.rule)) {
          db.prepare('UPDATE runtime.watch_state SET fingerprint=NULL,holds=NULL,cursor=NULL,error=NULL,failures=0 WHERE watch_id=?').run(item.id);
          db.prepare("UPDATE runtime.watch_readings SET outcome='changed' WHERE watch_id=? AND outcome='ask'").run(item.id);
        } else db.prepare("UPDATE runtime.watch_readings SET revision=? WHERE watch_id=? AND outcome='ask'").run(item.revision, item.id);
        db.prepare('UPDATE runtime.watch_state SET next_at=? WHERE watch_id=?').run(now, item.id);
      } else closeTrouble(item.id, now);
      audit(item.status === 'cancelled' ? 'user' : item.creator, item.status === 'cancelled' ? 'cancelled' : 'updated', item.id, now, [item.subject.kind, item.revision]);
      return get(owner, ref.id);
    }).immediate();
  }

  const openCards = (id: string, trouble: boolean) => db.prepare(`SELECT i.id,i.version FROM runtime.watch_hits h JOIN runtime.inbox_items i ON i.id=h.id
    WHERE h.watch_id=? AND i.mode=? AND i.status IN ('pending','applying')` + (trouble ? " AND json_extract(h.receipt,'$.trouble') IS NOT NULL" : ''))
    .all(id, mode) as { id: string; version: number }[];
  /** What could not be read is read again: the card about it asks for nothing any more. */
  function closeTrouble(id: string, now: number) {
    for (const card of openCards(id, true)) {
      db.prepare("UPDATE runtime.inbox_items SET status='expired',version=version+1 WHERE id=? AND version=? AND status='pending'").run(card.id, card.version);
      audit('system', 'expired', card.id, now, [card.version]);
    }
  }
  function finish(found: Omit<ObservationWork, 'before'>, now: number, reason: { reading?: Pick<Kept, 'id'> & { facts: ObservedFacts }; trouble?: ObservationTrouble; summary: string }) {
    const { item, place, owner } = found, { reading, trouble } = reason;
    const expired = !reading && !trouble;
    // An address longer than a card holds comes from an earlier version: it is cut, and a cut address is no link.
    const link = subjectLink(item.subject);
    const hit = observationHit.parse({
      version: 2, id: randomUUID(), watchId: item.id, revision: item.revision, ...(!expired && { eventId: reading?.id ?? randomUUID() }), runId: item.runId,
      kind: item.subject.kind, title: item.title, shown: subjectText(item.subject).slice(0, shownSubject.text),
      ...(link && link.length <= shownSubject.link && { link }), creator: item.creator, expired, trouble,
      at: new Date(now).toISOString(), action: reading ? item.action : { kind: 'notify' }, summary: reason.summary, facts: reading?.facts,
    });
    const ends = expired || (!!reading && !item.repeat);
    // One card at a time: while the last one is not read, what happens next is only a reading. The end is always told.
    const quiet = !ends && item.creator !== 'process' && openCards(item.id, false).length > 0;
    if (ends) write({ ...item, status: expired ? 'expired' : 'triggered', revision: item.revision + 1 }, place);
    audit(item.creator, expired ? 'expired' : trouble ? 'trouble' : 'triggered', item.id, now, [item.subject.kind, item.revision]);
    if (quiet) return undefined;
    // A waiting process consumes its own receipt; nobody has to read a card about it.
    if (item.creator !== 'process') {
      db.prepare('INSERT INTO runtime.watch_hits(id,watch_id,event_id,ts,receipt) VALUES(?,?,?,?,?)').run(hit.id, item.id, hit.eventId ?? null, now, JSON.stringify(hit));
      notify(hit);
    }
    return { owner, hit };
  }
  function expire(now: number): FoundHit[] {
    return db.prepare<[string, number], Row>(select + waiting + ' AND w.expires_at<=?').all(mode, now).flatMap(row => {
      try {
        const found = work(row);
        if (found) return db.transaction(() => finish(found, now, { summary: 'Срок наблюдения истёк, условие не выполнилось.' })).immediate() ?? [];
      } catch { /* It ends without a card: the others must not wait for it. */ }
      try { db.prepare("UPDATE watches SET definition=json_set(definition,'$.status','expired') WHERE id=?").run(row.id); } catch { /* Next time. */ }
      return [];
    });
  }
  function due(owner: string, now: number): ObservationWork[] {
    return db.prepare<[string, string, number, number], Row>(select + waiting + ' AND w.owner=? AND s.next_at<=? AND w.expires_at>? ORDER BY s.next_at')
      .all(mode, watchOwner.parse(owner), now, now).flatMap(row => {
        const found = complete(row);
        // Nothing here can read it, so it is not the next thing to do either.
        if (!found) db.prepare('UPDATE runtime.watch_state SET next_at=NULL WHERE watch_id=?').run(row.id);
        return found ?? [];
      });
  }
  /** A clock that was moved back leaves the next reading far ahead. A wait after failures is longer than the interval on purpose. */
  function rewind(now: number) {
    db.prepare(`UPDATE runtime.watch_state SET next_at=? + minutes * 60000 FROM (SELECT w.id AS id,json_extract(w.definition,'$.everyMinutes') AS minutes
      FROM watches w WHERE w.mode=? AND json_extract(w.definition,'$.version')=2` + waiting + `) AS mine
      WHERE watch_id=mine.id AND next_at>? + minutes * 60000 AND (error IS NULL OR updated_at>?)`).run(now, mode, now, now);
  }
  function complete(row: Row): ObservationWork | undefined {
    const found = work(row);
    const kept = found && row.fingerprint ? latest(found.item.id) : undefined;
    return found && { ...found, ...(kept && { before: { fingerprint: row.fingerprint!, holds: row.holds === null ? null : row.holds === 1,
      title: kept.title, facts: factsOf(kept), text: kept.text } }) };
  }
  function one(owner: string, id: string): ObservationWork { return complete(lookup(owner, id).row)!; }
  /** When there is something to do: a reading of this person's, or the end of anybody's term. */
  function next(owner: string | undefined) {
    const reading = owner ? db.prepare(`SELECT min(s.next_at) FROM watches w JOIN runtime.watch_state s ON w.id=s.watch_id
      WHERE w.mode=? AND w.owner=? AND json_extract(w.definition,'$.version')=2` + waiting).pluck().get(mode, owner) as number | null : null;
    const end = db.prepare(`SELECT min(w.expires_at) FROM watches w WHERE w.mode=? AND json_extract(w.definition,'$.version')=2` + waiting).pluck().get(mode) as number | null;
    return reading === null ? end ?? undefined : end === null ? reading : Math.min(reading, end);
  }
  function postpone(id: string, nextAt: number) { db.prepare('UPDATE runtime.watch_state SET next_at=? WHERE watch_id=?').run(nextAt, id); }

  /** Undefined when the observation changed or ended while it was read: then nothing of that reading counts. */
  function current(owner: string, ref: WatchRef) {
    const row = db.prepare<[string, string, string], Row>(select + waiting + ' AND w.owner=? AND w.id=?').get(mode, owner, ref.id);
    const found = row && work(row);
    return found && found.item.revision === ref.revision ? { ...found, row: row! } : undefined;
  }
  function unchanged(owner: string, ref: WatchRef, nextAt: number, now: number) {
    db.transaction(() => {
      if (!current(owner, ref)) return;
      db.prepare('UPDATE runtime.watch_state SET updated_at=?,next_at=?,failures=0,error=CASE WHEN error=\'budget\' THEN error END WHERE watch_id=?').run(now, nextAt, ref.id);
      closeTrouble(ref.id, now);
    }).immediate();
  }
  function record(owner: string, ref: WatchRef, reading: Reading, judged: Judgement, nextAt: number, now: number): FoundHit | undefined {
    return db.transaction(() => {
      const found = current(owner, ref);
      if (!found) return undefined;
      const seq = (found.row.position ?? 0) + Number(judged.outcome !== 'same');
      const id = randomUUID(), facts = observedFacts.parse(reading.facts);
      db.prepare(`UPDATE runtime.watch_state SET updated_at=?,next_at=?,cursor=?,position=?,fingerprint=?,holds=?,failures=0,
        error=CASE WHEN error='budget' THEN error END,initialized=1 WHERE watch_id=?`)
        .run(now, nextAt, reading.tag ?? null, seq, judged.fingerprint, judged.holds === null ? null : Number(judged.holds), ref.id);
      closeTrouble(ref.id, now);
      if (judged.outcome === 'same') return undefined;
      // Only the newest change is worth a question.
      if (judged.outcome === 'ask') db.prepare("UPDATE runtime.watch_readings SET outcome='changed' WHERE watch_id=? AND outcome='ask'").run(ref.id);
      db.prepare('INSERT INTO runtime.watch_readings(id,watch_id,revision,seq,at,fingerprint,title,facts,text,outcome) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(id, ref.id, ref.revision, seq, now, judged.fingerprint, reading.title.slice(0, 300), JSON.stringify(facts), reading.text, judged.outcome);
      db.prepare('DELETE FROM runtime.watch_readings WHERE watch_id=? AND seq<=?').run(ref.id, seq - keptReadings);
      db.prepare("UPDATE runtime.watch_readings SET text=NULL WHERE watch_id=? AND seq<=? AND outcome<>'ask'").run(ref.id, seq - 2);
      return judged.outcome === 'match' ? finish(found, now, { reading: { id, facts }, summary: judged.summary }) : undefined;
    }).immediate();
  }
  /** Five failures in a row, or one that only the person can help with, become a card. */
  function failed(owner: string, ref: WatchRef, trouble: ObservationTrouble, nextAt: number, now: number, summary: string): FoundHit | undefined {
    return db.transaction(() => {
      const found = current(owner, ref);
      if (!found) return undefined;
      // A limit of the server is waited out; it says nothing about the subject.
      const failures = found.failures + Number(trouble !== 'quota');
      db.prepare('UPDATE runtime.watch_state SET updated_at=?,next_at=?,failures=?,error=? WHERE watch_id=?').run(now, nextAt, failures, trouble, ref.id);
      const once = trouble === 'signin' && found.error !== 'signin';
      const process = found.item.creator === 'process' && ['signin', 'access', 'gone', 'variable', 'sends', 'unsupported'].includes(trouble);
      return once || (failures === 5 && found.failures === 4) || process ? finish(found, now, { trouble, summary }) : undefined;
    }).immediate();
  }
  function readings(owner: string, id: string): ObservationReading[] {
    lookup(owner, id);
    return db.prepare<[string], Kept>('SELECT id,seq,at,fingerprint,title,facts,text,outcome FROM runtime.watch_readings WHERE watch_id=? ORDER BY seq DESC LIMIT ' + keptReadings)
      .all(id).map(kept => observationReading.parse({ seq: kept.seq, at: new Date(kept.at).toISOString(), title: kept.title, facts: factsOf(kept),
        start: (kept.text ?? '').slice(0, 2000), outcome: kept.outcome }));
  }

  /** The oldest change of this person that waits for Codex. */
  function question(owner: string, day: string, each: number): ObservationQuestion | undefined {
    const rows = db.prepare<[string, string, string, number], Row & { seq: number }>(select.replace('SELECT ', 'SELECT q.seq,').replace('WHERE', 'JOIN runtime.watch_readings q ON q.watch_id=w.id WHERE') +
      waiting + " AND w.owner=? AND q.outcome='ask' AND q.revision=json_extract(w.definition,'$.revision') AND (s.checks_day IS NOT ? OR s.checks<?) ORDER BY q.at LIMIT 1")
      .all(mode, watchOwner.parse(owner), day, each);
    const found = rows[0] && work(rows[0]);
    if (!found) return undefined;
    const kept = db.prepare<[string, number], Kept>('SELECT * FROM runtime.watch_readings WHERE watch_id=? AND seq=?').get(found.item.id, rows[0]!.seq)!;
    const before = db.prepare('SELECT text FROM runtime.watch_readings WHERE watch_id=? AND seq<? ORDER BY seq DESC LIMIT 1').pluck().get(found.item.id, kept.seq) as string | null | undefined;
    return { owner, item: found.item, seq: kept.seq, title: kept.title, facts: factsOf(kept), before: before ?? '', now: kept.text ?? '' };
  }
  /** Takes one check out of the day's budget before it is made: a crash never makes checks free. */
  function spend(id: string, day: string, each: number, total: number) {
    return db.transaction(() => {
      const used = db.prepare('SELECT coalesce(sum(checks),0) FROM runtime.watch_state WHERE checks_day=?').pluck().get(day) as number;
      const own = db.prepare('SELECT checks FROM runtime.watch_state WHERE watch_id=? AND checks_day=?').pluck().get(id, day) as number | undefined;
      if (used >= total || (own ?? 0) >= each) return false;
      db.prepare("UPDATE runtime.watch_state SET checks=?,checks_day=?,error=CASE WHEN error='budget' THEN NULL ELSE error END WHERE watch_id=?").run((own ?? 0) + 1, day, id);
      return true;
    }).immediate();
  }
  function outOfBudget(owner: string) {
    db.prepare(`UPDATE runtime.watch_state SET error='budget' WHERE error IS NULL AND watch_id IN (SELECT w.id FROM watches w
      JOIN runtime.watch_readings q ON q.watch_id=w.id WHERE w.mode=? AND w.owner=? AND q.outcome='ask' AND q.revision=json_extract(w.definition,'$.revision')` + waiting + ')').run(mode, owner);
  }
  /** `met` is the state of the condition; it is news only when it was not met before. */
  function answer(owner: string, asked: Pick<ObservationQuestion, 'item' | 'seq'>, verdict: { met: boolean; summary: string }, now: number): FoundHit | undefined {
    return db.transaction(() => {
      const found = current(owner, asked.item);
      if (!found) return undefined;
      const kept = db.prepare<[string, number], Kept>("SELECT * FROM runtime.watch_readings WHERE watch_id=? AND seq=? AND outcome='ask'").get(asked.item.id, asked.seq);
      if (!kept) return undefined;
      const news = verdict.met && found.row.holds !== 1;
      db.prepare('UPDATE runtime.watch_readings SET outcome=? WHERE id=?').run(news ? 'match' : 'no', kept.id);
      db.prepare('UPDATE runtime.watch_state SET holds=?,error=CASE WHEN error=\'check\' THEN NULL ELSE error END WHERE watch_id=?').run(Number(verdict.met), asked.item.id);
      return news ? finish(found, now, { reading: { id: kept.id, facts: factsOf(kept) }, summary: verdict.summary }) : undefined;
    }).immediate();
  }
  /** Codex gave no usable answer: the change stays a reading, the next one asks again. */
  function unanswered(owner: string, asked: Pick<ObservationQuestion, 'item' | 'seq'>) {
    db.prepare("UPDATE runtime.watch_readings SET outcome='changed' WHERE watch_id=? AND seq=? AND outcome='ask'").run(asked.item.id, asked.seq);
    if (current(owner, asked.item)) db.prepare("UPDATE runtime.watch_state SET error='check' WHERE watch_id=?").run(asked.item.id);
  }

  /** After a start: the runs that waited are gone, and a card written before a crash wins over a definition that still waits. */
  function restore(now: number) {
    const receipts = db.prepare('SELECT receipt FROM runtime.watch_hits WHERE watch_id=? AND receipt IS NOT NULL ORDER BY rowid DESC LIMIT 1').pluck();
    const one = db.transaction((row: Row) => {
      const found = work(row);
      if (!found) {
        // Written by a newer version or damaged: nothing here can read it, so nothing waits for it.
        db.prepare("UPDATE watches SET definition=json_set(definition,'$.status','cancelled') WHERE id=?").run(row.id);
        return;
      }
      const { item, place } = found, saved = receipts.get(item.id);
      const hit = saved ? observationHit.safeParse(JSON.parse(String(saved))).data : undefined;
      if (item.creator === 'process') {
        write({ ...item, status: 'cancelled', revision: item.revision + 1 }, place);
        audit('system', 'cancelled', item.id, now, [item.subject.kind, item.revision]);
      } else if (hit && !hit.trouble && hit.revision >= item.revision && (hit.expired || !item.repeat)) {
        write({ ...item, status: hit.expired ? 'expired' : 'triggered', revision: hit.revision + 1 }, place);
        audit('system', 'recovered', item.id, now, [item.subject.kind, item.revision]);
      // The state lives in the other database: a restored copy or a reset may have the observation without it.
      } else if (row.next_at === null) db.prepare(`INSERT INTO runtime.watch_state(watch_id,updated_at,next_at) VALUES(?,0,?)
        ON CONFLICT(watch_id) DO UPDATE SET next_at=excluded.next_at`).run(item.id, now);
    });
    for (const row of db.prepare<[string], Row>(select + waiting).all(mode)) try { one.immediate(row); } catch { /* The others are restored all the same. */ }
  }
  /**
   * Outside the training profile nothing delivers the events of the former connections any more (S8-10). Their observations
   * end here, whatever version wrote them, and each person gets one card with the way on.
   */
  function retire(now: number): FoundHit[] {
    return db.transaction(() => {
      const rows = db.prepare(`SELECT w.id,w.owner,w.source,w.target,json_extract(w.definition,'$.creator') AS creator FROM watches w
        WHERE w.mode=? AND w.owner IS NOT NULL AND w.definition IS NOT NULL AND json_extract(w.definition,'$.version') IS NULL` + waiting + ' ORDER BY w.rowid')
        .all(mode) as { id: string; owner: string; source: string; target: string; creator: string }[];
      const hits: FoundHit[] = [];
      for (const { id, source } of rows) {
        db.prepare(`UPDATE watches SET definition=json_set(definition,'$.status','cancelled','$.revision',coalesce(json_extract(definition,'$.revision'),0)+1) WHERE id=?`).run(id);
        db.prepare('DELETE FROM runtime.watch_checks WHERE watch_id=?').run(id);
        audit('system', 'cancelled', id, now, [source, 'removed']);
      }
      for (const owner of new Set(rows.map(row => row.owner))) {
        const own = rows.filter(row => row.owner === owner && row.creator !== 'process');
        const trackers = own.filter(row => ['jira', 'gitlab', 'sentry'].includes(row.source));
        const [first] = trackers.length ? trackers : own;
        if (!first) continue;
        const names = trackers.map(row => ({ jira: 'Jira', gitlab: 'GitLab', sentry: 'Sentry' })[row.source] + ' · ' + row.target);
        const hit = observationHit.parse({ version: 2, id: randomUUID(), watchId: first.id, revision: 1, kind: 'removed', title: 'Старые наблюдения закрыты',
          shown: (names.join(', ') || 'Переписка').slice(0, 300), creator: 'user', expired: true, at: new Date(now).toISOString(), action: { kind: 'notify' },
          summary: 'Подключения, которые присылали эти события, удалены. Создайте наблюдение по ссылке: «Поток» прочитает её сам.' });
        // Its term may have ended already, with a card of its own.
        if (!db.prepare('INSERT OR IGNORE INTO runtime.watch_hits(id,watch_id,event_id,ts,receipt) VALUES(?,?,NULL,?,?)').run(hit.id, first.id, now, JSON.stringify(hit)).changes) continue;
        notify(hit);
        hits.push({ owner, hit });
      }
      return hits;
    }).immediate();
  }
  /**
   * A file or a folder the person chose in the system dialog. The window and a process keep only its id. An observation
   * copies the path; a process names the id for as long as one of its versions does.
   */
  function pick(owner: string, path: string, type: 'file' | 'folder', now: number) {
    return db.transaction(() => {
      db.prepare(`DELETE FROM runtime.watch_picks WHERE at<? AND NOT EXISTS
        (SELECT 1 FROM runtime.workflow_changes c WHERE instr(c.document,watch_picks.id)>0)`).run(now - 86_400_000);
      const id = randomUUID();
      db.prepare('INSERT INTO runtime.watch_picks(id,owner,path,type,at) VALUES(?,?,?,?,?)').run(id, watchOwner.parse(owner), path, type, now);
      return id;
    }).immediate();
  }
  function picked(owner: string, id: string) {
    return db.prepare<[string, string], { path: string; type: 'file' | 'folder' }>('SELECT path,type FROM runtime.watch_picks WHERE id=? AND owner=?').get(runId.parse(id), watchOwner.parse(owner));
  }
  /** Cards that wait for this person: the number at the menu bar icon counts each once. */
  function pending(owner: string) {
    return Number(db.prepare(`SELECT count(*) FROM runtime.inbox_items i JOIN runtime.watch_hits h ON h.id=i.id JOIN watches w ON w.id=h.watch_id
      WHERE i.mode=? AND w.mode=i.mode AND w.owner=? AND i.status IN ('pending','applying') AND json_extract(h.receipt,'$.version')=2`).pluck().get(mode, watchOwner.parse(owner)));
  }
  return { create, revise, get, has, list, one, due, next, rewind, postpone, unchanged, record, failed, readings, question, spend, outOfBudget, answer, unanswered,
    expire, restore, retire, pending, pick, picked };
}
export type ObservationStore = ReturnType<typeof observationStore>;
