import { createHash } from 'node:crypto';
import { memoryDocument, memoryEntry, memoryTitle, scopeName, type MemoryEntry, type MemoryProblem, type MemoryScope } from '@flow/shared';

/** The whole file cannot be read, and why. */
export class MemoryFileError extends Error {
  constructor(readonly reason: MemoryProblem['reason']) { super('Unreadable memory file'); }
}

export const maximumNotes = 1000;
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const note = /^(\s*[-*+] )(.+?) +<!-- id:(\S+) src:([a-z]+)\/(\S+) by:(\S+) ok:(\S+) (\S+)(.*?) -->\s*$/u;
const item = /^( {0,3}[-*+] +)(\S.*?)\s*$/u;
const day = /^\d{4}-\d{2}-\d{2}$/;

function parseLine(scope: MemoryScope, line: string) {
  const match = note.exec(line);
  if (!match) {
    if (/<!--\s*id\s*:/.test(line)) throw new Error('Invalid memory annotation');
    return;
  }
  const [, , text, id, kind, source, by, approval, time, extra] = match;
  const metadata = new Map<string, string>();
  for (const token of extra!.trim().split(/\s+/).filter(Boolean)) {
    const split = token.indexOf(':');
    const key = token.slice(0, split);
    if (split < 1 || metadata.has(key) || !['type', 'external', 'repo', 'internal', 'pin', 'until', 'step', 'session', 'seq', 'decision'].includes(key))
      throw new Error('Unknown memory metadata');
    metadata.set(key, token.slice(split + 1));
  }
  function flag(key: string) {
    const value = metadata.get(key);
    if (value !== undefined && !['0', '1'].includes(value)) throw new Error('Invalid memory flag');
    return value === '1';
  }
  const confirmedBy = scope.kind === 'team' ? 'team' : ['user', 'rule', 'file'].includes(approval!) ? approval : 'file';
  return memoryEntry.parse({
    id, scope, text, by: /^[a-z][a-z0-9-]*$/.test(by!) ? by : 'user',
    category: metadata.get('type') ?? 'lesson', confirmedBy,
    confirmedAt: day.test(time!) ? time + 'T00:00:00.000Z' : time,
    source: { kind, id: source, external: metadata.get('external') ?? 'unknown',
      internal: flag('internal'), repo: metadata.get('repo'), decision:metadata.get('decision'),step: metadata.get('step'),
      session: metadata.get('session'), seq: metadata.has('seq') ? Number(metadata.get('seq')) : undefined },
    pinned: flag('pin'), expiresAt: metadata.get('until') ?? null,
  });
}

// The id is made from the text, so the same line keeps it until Flow writes it down.
function byHand(scope: MemoryScope, line: string, written: Date, taken: (id: string) => boolean) {
  const text = item.exec(line)?.[2];
  // The notes of a team change through its repository only, with an annotation.
  if (!text || scope.kind === 'team') return;
  let id;
  for (let copy = 0; !id || taken(id); copy++) id = 'm-f' + hash([scopeName(scope), text, copy].join('\n')).slice(0, 24);
  return memoryEntry.parse({ id, scope, text, by: 'user', category: 'fact', confirmedBy: 'file',
    confirmedAt: written.toISOString(), source: { kind: 'file', id: 'manual', external: 'unknown', internal: false },
    pinned: false, expiresAt: null });
}

function render(entry: MemoryEntry) {
  const { text, id, source, by, confirmedBy, confirmedAt, category, pinned, expiresAt } = entry;
  return text + ' <!-- ' + [
    'id:' + id, 'src:' + source.kind + '/' + source.id, 'by:' + by, 'ok:' + confirmedBy, confirmedAt,
    'type:' + category, source.decision && 'decision:' + source.decision, source.step && 'step:' + source.step, source.session && 'session:' + source.session,
    source.seq && 'seq:' + source.seq, 'external:' + source.external, source.repo && 'repo:' + source.repo,
    source.internal && 'internal:1', pinned && 'pin:1', expiresAt && 'until:' + expiresAt,
  ].filter(Boolean).join(' ') + ' -->';
}

function heading(scope: MemoryScope, title?: string) {
  const name = scope.kind === 'team' ? 'repo' : scope.kind;
  return ['---', 'scope: ' + name, ...('key' in scope ? [name + ': ' + scope.key] : []), ...(title ? ['title: ' + title] : []), '---', ''];
}

/** The lines between the two «---» at the top. A file written by hand may have none. */
function header(scope: MemoryScope, lines: string[]) {
  const end = lines[0] === '---' ? lines.indexOf('---', 1) : -1;
  if (end < 1 || end > 30) return { end: -1 };
  function field(key: string) {
    const [value, ...more] = lines.slice(1, end).filter(line => line.startsWith(key + ':'));
    if (more.length) throw new MemoryFileError('area');
    return value?.slice(key.length + 1).trim();
  }
  const name = scope.kind === 'team' ? 'repo' : scope.kind;
  const area = field('scope'), key = 'key' in scope && field(name);
  if ((area && area !== name) || (key && 'key' in scope && key !== scope.key))
    throw new MemoryFileError('area');
  return { end, title: scope.kind === 'topic' ? memoryTitle.safeParse(field('title')).data : undefined };
}

export interface FileOptions {
  /** When the file was last written: the date of the lines the person added by hand. */
  written?: Date;
  sensitive?: (entry: MemoryEntry) => boolean;
}
type LineProblem = { line: number; reason: 'text' | 'duplicate' | 'secret' };

/**
 * A list item is a note. The ones Flow wrote carry an annotation; an item written by hand becomes a note of the person
 * and is annotated on the next write (S8-09). A line that cannot be a note is reported and left alone, so one damaged
 * line does not close the file. Everything else in a hand-edited document is neither read nor reserialized.
 */
export function parseMarkdown(scope: MemoryScope, raw: string | null, { written = new Date(0), sensitive }: FileOptions = {}) {
  const original = raw ?? '';
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw === null ? [] : original.split(eol);
  const { end, title } = header(scope, lines);
  const found = new Map<string, { entry: MemoryEntry; at: number }>();
  const problems: LineProblem[] = [];
  let fence: string | undefined;
  for (let i = end + 1; i < lines.length; i++) {
    const line = lines[i]!;
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]![0];
    if (mark && (!fence || fence === mark)) { fence = fence ? undefined : mark; continue; }
    let entry;
    try { entry = parseLine(scope, line) ?? (fence ? undefined : byHand(scope, line, written, id => found.has(id))); }
    catch { problems.push({ line: i + 1, reason: 'text' }); continue; }
    if (!entry) continue;
    if (found.has(entry.id)) problems.push({ line: i + 1, reason: 'duplicate' });
    else if (sensitive?.(entry)) problems.push({ line: i + 1, reason: 'secret' });
    else found.set(entry.id, { entry, at: i });
  }
  if (found.size > maximumNotes) throw new MemoryFileError('size');
  const document = memoryDocument.parse({ scope, revision: raw === null ? null : hash(raw), title,
    entries: Array.from(found.values(), ({ entry }) => entry) });
  function text(updated: string[], name?: string) {
    return (end < 0 ? [...heading(scope, name ?? title), ...(raw === null ? ['## Заметки', ''] : []), ...updated] : updated).join(eol);
  }
  function annotated() {
    const updated = [...lines];
    for (const { entry, at } of found.values()) if (!note.test(updated[at]!)) updated[at] = item.exec(updated[at]!)![1]! + render(entry);
    return updated;
  }
  function append(entries: MemoryEntry[], name?: string) {
    const updated = annotated();
    if (updated.length && updated.at(-1) !== '') updated.push('');
    updated.push(...entries.map(entry => '- ' + render(entry)), '');
    return text(updated, name);
  }
  function change(id: string, next: MemoryEntry | null) {
    const place = found.get(id);
    if (!place) {
      if (!next) throw new Error('Unknown memory entry');
      return append([next]);
    }
    const updated = annotated();
    if (next) updated[place.at] = note.exec(updated[place.at]!)![1] + render(next);
    else updated.splice(place.at, 1);
    return text(updated);
  }
  return { document, problems, change, append };
}
