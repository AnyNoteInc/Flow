import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pinnedDirectory, readServerSources, sourceDigest } from '@flow/config';
import { exchangePreview, readExchangeMessage, type ExchangePreview } from '@flow/shared';
import { searchReadInbox } from './okno-stdio';

type Window = { since: string; until: string };
type Sensitive = (value: string) => boolean;
type Known = (letter: Pick<ExchangePreview, 'date' | 'sender' | 'subject'>) => boolean;
const day = 86_400_000;
// Letters read after their day was summarized, and days lost to a failed run, are looked up again for a week.
const earlierDays = 6 * day;
const moscow = (time: number) => new Date(time + 3 * 3_600_000).toISOString();
const localDay = (time: number) => moscow(time).slice(0, 10);
const clean = (value: string) => value.replace(/\s+/gu, ' ').trim();

// The search has day precision. Recheck each timestamp, state and envelope
// locally, including boundaries during catch-up. Never pass the raw response on.
// Letters with a summary are left out before the limit, so that they cannot displace new ones.
export function readPreviews(found: { messages: unknown[]; partial: boolean }, window: Window, sensitive: Sensitive, isKnown: Known = () => false) {
  const since = Date.parse(window.since), until = Date.parse(window.until);
  const items: ExchangePreview[] = [];
  const seen = new Set<string>();
  let complete = !found.partial, known = 0;
  const rows = found.messages.flatMap(raw => {
    const row = readExchangeMessage.safeParse(raw);
    const time = row.success ? Date.parse(row.data.received) : NaN;
    if (row.success && Number.isFinite(time)) return [{ ...row.data, time }];
    complete = false;
    return [];
  }).sort((a, b) => b.time - a.time);
  for (const { id, time, from, subject, untrusted_preview: body } of rows) {
    if (time < since || time >= until || seen.has(id)) continue;
    const text = /^-----BEGIN UNTRUSTED DATA-----\r?\n([\s\S]+)\r?\n-----END UNTRUSTED DATA-----\s*$/.exec(body)?.[1];
    if (!text || /-----(?:BEGIN|END) UNTRUSTED DATA-----/.test(text) || sensitive(JSON.stringify([from, subject, text]))) {
      complete = false;
      continue;
    }
    // Drop whole standalone web addresses locally, after checking the original
    // for credentials. Reject link-only mail and revalidate the remaining text.
    const preview = clean(text.replace(/(?:^|\s)https?:\/\/\S+/giu, ' '));
    if (!/[\p{L}\p{N}]/u.test(preview)) { complete = false; continue; }
    const item = exchangePreview.safeParse({
      date: moscow(time).slice(0, 16).replace('T', ' '), sender: clean(from), subject: clean(subject), preview,
    });
    if (!item.success || sensitive(JSON.stringify(item.data))) { complete = false; continue; }
    seen.add(id);
    if (isKnown(item.data)) { known++; continue; }
    if (items.length >= 50) { complete = false; break; }
    items.push(item.data);
  }
  return { complete, items, known };
}

// Never open okno's private config. File replacement or an in-place change
// invalidates the consent, as does a change to the executable or declaration.
function stamp(path: string, executable: boolean, fd?: number) {
  const uid = BigInt(process.getuid!());
  const parent = lstatSync(dirname(path), { bigint: true });
  const s = fd === undefined ? lstatSync(path, { bigint: true }) : fstatSync(fd, { bigint: true });
  if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o022n) ||
      !s.isFile() || s.nlink !== 1n || realpathSync(path) !== path || s.uid !== uid ||
      (s.mode & (executable ? 0o022n : 0o077n)) || s.size < 1n ||
      (executable && (!(s.mode & 0o100n) || s.size > 128n * 1024n * 1024n))) throw new Error('Untrusted mail source');
  return [s.dev, s.ino, s.birthtimeNs, s.ctimeNs, s.mtimeNs, s.size].join('.');
}

export function exchangeMail(home: string, sensitive: Sensitive, user = homedir(), find = searchReadInbox) {
  const verify = pinnedDirectory(home);
  const binary = join(user, '.local/bin/perry');
  const config = join(user, 'Library/Application Support/okno/config.toml');
  let cached: { stamp: string; digest: string } | undefined;
  function fingerprint() {
    try {
      const sources = readServerSources(home, sensitive, { kind: 'user' }, verify).entries.filter(row => row.name === 'okno');
      const source = sources[0];
      if (!source || sources.length !== 1 || source.path !== 'mcp/okno.toml') return;
      const v = source.value;
      if (!('command' in v) || v.command !== binary || v.enabled === false || v.env || v.cwd || v.flow ||
          v.disabled_tools?.includes('search_mail') || (v.enabled_tools && !v.enabled_tools.includes('search_mail')) ||
          JSON.stringify(v.args) !== JSON.stringify(['tools', 'okno', 'mcp', 'serve'])) return;
      const file = stamp(binary, true);
      if (cached?.stamp !== file) {
        const fd = openSync(binary, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          if (stamp(binary, true, fd) !== file) return;
          const bytes = readFileSync(fd);
          if (stamp(binary, true) !== file || bytes.length < 32 || ![0xcffaedfe, 0xcafebabe, 0xcafebabf].includes(bytes.readUInt32BE())) return;
          cached = { stamp: file, digest: sourceDigest(bytes) };
        } finally { closeSync(fd); }
      }
      // The version covers the interval too: a wider search needs a new publication.
      return sourceDigest(JSON.stringify(['okno.search_mail.v2', source.fingerprint, cached, stamp(config, false)]));
    } catch { return; }
  }
  async function search(window: Window, signal: AbortSignal, authorized: () => boolean, isKnown?: Known, lookback = earlierDays) {
    const since = Date.parse(window.since), until = Date.parse(window.until);
    if (!(since < until) || signal.aborted || !authorized()) throw new Error('Mail unavailable');
    async function page(from: number, to: number) {
      const found = await find({ binary, config, home: user, signal, authorized, after: localDay(from), before: localDay(to - 1 + day) });
      if (signal.aborted || !authorized()) throw new Error('Mail access revoked');
      return found;
    }
    const recent = await page(since, until);
    // A long or failed search of the earlier days must not cost the summary of the last one.
    const earlier = !lookback ? { messages: [], partial: false } : await page(since - lookback, since).catch(() => ({ messages: [], partial: true }));
    if (signal.aborted || !authorized()) throw new Error('Mail access revoked');
    const { complete, items, known } = readPreviews(
      { messages: [...recent.messages, ...earlier.messages], partial: recent.partial || earlier.partial },
      { since: new Date(since - lookback).toISOString(), until: window.until }, sensitive, isKnown);
    // Only the last day decides whether an empty result means that the mailbox could not be read.
    const unreadable = !items.length && !known && !readPreviews(recent, window, sensitive).complete;
    return { complete, items, unreadable };
  }
  return { fingerprint, search };
}
export type ExchangeMail = ReturnType<typeof exchangeMail>;
