import { companyCursor, credentialLiteral, plainInstruction, referenceName, sourceChange, type SourceChange } from '@flow/shared';
import { RetryLater } from './batches.js';

// Requests to the company systems (S6-06, S6-08). A transport sends one request to a path below
// the connection's origin; certificates and tokens belong to it (company-http.ts). Readers and
// clients here never see a secret: they build paths, queries and bodies and parse what comes back.
export interface ApiRequest {
  path: string; query: Array<[string, string]>;
  /** GET when absent. Writes go only through clients that the inbox authorized. */
  method?: 'POST' | 'PUT'; body?: unknown;
}
/** Header names in lower case. */
export interface ApiResponse { status: number; headers: Record<string, string | undefined>; body: unknown }
export type ApiTransport = (request: ApiRequest) => Promise<ApiResponse>;

/** What went wrong, in the terms of «Настройки → Подключения». */
export type ApiFailureKind = 'credentials' | 'permissions' | 'address' | 'certificate' | 'unreachable' | 'unavailable' |
  'incompatible' | 'conflict';
export class ApiFailure extends Error {
  constructor(readonly kind: ApiFailureKind, readonly status?: number) { super('Company API failed: ' + kind); }
}

function retryAfter(value: string | undefined, now: number) {
  if (!value) return undefined;
  const seconds = /^\d{1,6}$/.test(value.trim()) ? Number(value) : Math.ceil((Date.parse(value) - now) / 1000);
  return Number.isFinite(seconds) ? Math.min(3600, Math.max(1, seconds)) : undefined;
}

/** One request. A rate limit becomes RetryLater, so the poller waits without moving its cursor. */
export async function call(transport: ApiTransport, request: ApiRequest, now = Date.now()) {
  const response = await transport(request);
  const { status } = response;
  if (status >= 200 && status < 300) return response;
  if (status === 429 || status === 503) {
    const seconds = retryAfter(response.headers['retry-after'], now);
    if (seconds) throw new RetryLater(seconds);
  }
  if (status === 401) throw new ApiFailure('credentials', status);
  if (status === 403) throw new ApiFailure('permissions', status);
  if (status === 404) throw new ApiFailure('address', status);
  if (status === 409) throw new ApiFailure('conflict', status);
  if (status >= 500 || status === 429 || status === 408) throw new ApiFailure('unavailable', status);
  throw new ApiFailure('incompatible', status);
}
/** The server's clock: settle windows and relative queries follow it, not the laptop's. */
export function serverTime(response: ApiResponse, fallback: number) {
  const value = Date.parse(response.headers.date ?? '');
  return Number.isFinite(value) ? value : fallback;
}

/**
 * Objects last changed before `at` were read, and at `at` the ones with ids up to `id`. Ids are
 * the systems' numeric object ids, so the order is total and survives a restart.
 *
 * An object read during a pass hands over every change since `since`, the start of the pass.
 * Reading only changes since `at` would lose one: a laptop sleeps, an issue changes at 10:00 and
 * again at 12:00, another issue at 11:00. The catch-up reads the 11:00 issue first and moves to
 * 11:00, then reaches the first issue, whose 10:00 change is older than the cursor. A pass ends
 * when it reaches the settle line; the next one starts at the oldest change it saw but could not
 * yet read. Changes read twice carry the same revision, and routing keeps one.
 */
export interface Position { at: number; id: number; since: number }
export function readPosition(cursor: string | null): Position | undefined {
  // A recorded counter, or nothing, starts a fresh baseline.
  if (!cursor || !companyCursor.safeParse(cursor).success) return undefined;
  const [head, since] = cursor.slice(3).split('.');
  const [at, id] = head!.split('-');
  return { at: Number(at), id: Number(id ?? 0), since: Number(since ?? at) };
}
export function writePosition(position: Position) {
  const { at, id, since } = position;
  return companyCursor.parse('at:' + at + (id ? '-' + id : '') + (since < at ? '.' + since : ''));
}
export const isAfter = (at: number, id: number, position: Position) => at > position.at || (at === position.at && id > position.id);
export const numericId = (value: unknown) => {
  const text = String(value);
  if (!/^[1-9][0-9]{0,14}$/.test(text)) throw new ApiFailure('incompatible');
  return Number(text);
};
export function timestamp(value: unknown) {
  // Jira writes +0300; the rest of Flow expects +03:00 or Z.
  const text = typeof value === 'string' ? value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2') : '';
  const at = Date.parse(text);
  if (!Number.isFinite(at)) throw new ApiFailure('incompatible');
  return at;
}

/** A name for rules and watches: the system's own when it fits, else a stable ASCII form. */
export function referenceOf(value: unknown, fallback: string) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (referenceName.safeParse(text).success) return text;
  const ascii = text.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^[^A-Za-z0-9]+|-+$/g, '').slice(0, 80);
  if (referenceName.safeParse(ascii).success) return ascii;
  const spare = fallback.slice(0, 80).replace(/[^A-Za-z0-9]+$/, '');
  return referenceName.safeParse(spare).success ? spare : 'unknown';
}
/**
 * Comment text as an event may carry it: up to 300 characters, links and template markers
 * replaced. Text that still looks like a secret or a command is not carried at all.
 */
export function commentText(value: unknown) {
  const raw = typeof value === 'string' ? value : '';
  const text = raw.replace(/[\p{Cc}]/gu, char => char === '\n' || char === '\t' ? char : ' ')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[ссылка]').replace(/\{\{|\$\{/g, '{ ').trim();
  const cut = text.length > 300 ? text.slice(0, 299).trimEnd() + '…' : text;
  return cut && !credentialLiteral(raw) && plainInstruction.max(300).safeParse(cut).success
    ? cut : 'Текст комментария не показан. Откройте его в исходной системе.';
}

/** One object of a company system with its changes since the cursor, in the order of the scan. */
export interface Unit<T> { at: number; id: number; items: T[] }
export interface Scan<T> {
  units: Unit<T>[];
  /** Every object changed before `until` was seen, so the cursor may move up to it. */
  complete: boolean;
  until: number;
  /** The oldest change since the pass started on an object still inside the settle window. */
  waiting?: number;
  /**
   * When several lists are merged and one of them stopped early: every object up to here was
   * seen in all of them. Objects after it wait for the next request, and the pass goes on.
   */
  horizon?: Position;
}
/**
 * Packs units into one page of at most 100 items. An object's changes stay on one page:
 * the cursor only ever stands between objects. More than 100 changes of one object since
 * the last poll keep the latest 100.
 */
export function pack<T>(scan: Scan<T>, position: Position) {
  const items: T[] = [];
  let last = position;
  const units = [...scan.units].sort((a, b) => a.at - b.at || a.id - b.id);
  const { horizon } = scan;
  for (const unit of units) {
    if (!isAfter(unit.at, unit.id, position) || unit.at >= scan.until || (horizon && isAfter(unit.at, unit.id, horizon))) continue;
    if (items.length && items.length + unit.items.length > 100)
      return { items, next: writePosition(last), more: true };
    items.push(...unit.items.slice(-100));
    last = { at: unit.at, id: unit.id, since: position.since };
  }
  if (scan.complete && scan.until > last.at) {
    // A new pass starts at the settle line, or earlier if a waiting object has older changes.
    const since = Math.max(position.since, Math.min(scan.until, scan.waiting ?? scan.until));
    return { items, next: writePosition({ at: scan.until, id: 0, since }), more: false };
  }
  if (!scan.complete && horizon && isAfter(horizon.at, horizon.id, last) && horizon.at < scan.until)
    return { items, next: writePosition({ at: horizon.at, id: horizon.id, since: position.since }), more: true };
  if (!scan.complete && last === position) throw new Error('Stalled company cursor');
  return { items, next: writePosition(last), more: !scan.complete };
}
export function change(input: SourceChange) { return sourceChange.parse(input); }
