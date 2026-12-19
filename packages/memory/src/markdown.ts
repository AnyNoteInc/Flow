import { createHash } from 'node:crypto';
import { memoryDocument, memoryEntry, type MemoryEntry, type MemoryScope } from '@flow/shared';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const note = /^(\s*[-*+] )(.+?) +<!-- id:(\S+) src:([a-z]+)\/(\S+) by:(\S+) ok:(\S+) (\S+)(.*?) -->\s*$/u;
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

function render(entry: MemoryEntry) {
  const { text, id, source, by, confirmedBy, confirmedAt, category, pinned, expiresAt } = entry;
  return text + ' <!-- ' + [
    'id:' + id, 'src:' + source.kind + '/' + source.id, 'by:' + by, 'ok:' + confirmedBy, confirmedAt,
    'type:' + category, source.decision && 'decision:' + source.decision, source.step && 'step:' + source.step, source.session && 'session:' + source.session,
    source.seq && 'seq:' + source.seq, 'external:' + source.external, source.repo && 'repo:' + source.repo,
    source.internal && 'internal:1', pinned && 'pin:1', expiresAt && 'until:' + expiresAt,
  ].filter(Boolean).join(' ') + ' -->';
}

function heading(scope: MemoryScope) {
  const name = scope.kind === 'team' ? 'repo' : scope.kind;
  return ['---', 'scope: ' + name, ...('key' in scope ? [name + ': ' + scope.key] : []), '---', '', '## Заметки', ''].join('\n');
}

// Only annotated list items belong to Flow. Do not reserialize the rest
// of a hand-edited document or evaluate any Markdown or YAML directives.
export function parseMarkdown(scope: MemoryScope, raw: string | null) {
  const original = raw ?? heading(scope);
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const lines = original.split(eol);
  if (lines[0] !== '---') throw new Error('Missing memory header');
  const end = lines.indexOf('---', 1);
  if (end < 2 || end > 30) throw new Error('Invalid memory header');
  const header = lines.slice(1, end);
  const name = scope.kind === 'team' ? 'repo' : scope.kind;
  const field = (key: string, value: string) => {
    const values = header.filter(line => line.startsWith(key + ':'));
    if (values.length !== 1 || values[0]!.slice(key.length + 1).trim() !== value) throw new Error('Different memory area');
  };
  field('scope', name);
  if ('key' in scope) field(name, scope.key);
  const positions = new Map<string, number>();
  const entries: MemoryEntry[] = [];
  for (let i = end + 1; i < lines.length; i++) {
    const entry = parseLine(scope, lines[i]!);
    if (entry) { positions.set(entry.id, i); entries.push(entry); }
  }
  const document = memoryDocument.parse({ scope, revision: raw === null ? null : hash(raw), entries });
  function change(id: string, next: MemoryEntry | null) {
    const updated = [...lines];
    const index = positions.get(id);
    if (index === undefined) {
      if (!next) throw new Error('Unknown memory entry');
      if (updated.at(-1) !== '') updated.push('');
      updated.push('- ' + render(next), '');
    } else if (next) updated[index] = note.exec(updated[index]!)![1] + render(next);
    else updated.splice(index, 1);
    return updated.join(eol);
  }
  return { document, change };
}
