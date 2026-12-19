import { commPost, type CommPost } from '@flow/shared';
import letters from './fixtures/letters.json' with { type: 'json' };
import { postTime, type CommPage } from './mattermost.js';

export const mailbox = { channel: 'mail', connection: 'training-mail' } as const;
export const inboxAddress = 'me@example.invalid';
const token = /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,75}@example\.invalid$/;
const authors = new Map([['vera@example.invalid','Вера'],['pavel@example.invalid','Павел'],['team@example.invalid','Команда стенда']]);
const ref = (raw: string) => {
  if (raw[0] !== '<' || raw.at(-1) !== '>' || !token.test(raw.slice(1,-1))) throw new Error('Bad reference');
  return raw.slice(1,-1);
};
function headers(raw: string) {
  if (!raw || Buffer.byteLength(raw) > 65536 || raw.includes(String.fromCharCode(0)) || /\r(?!\n)|(?<!\r)\n/.test(raw)) throw new Error('Invalid EML');
  const split = raw.indexOf('\r\n\r\n');
  if (split < 0 || split > 8192) throw new Error('Invalid envelope');
  const fields = new Map<string,string>();
  const lines = raw.slice(0,split).split('\r\n');
  if (lines.length > 32) throw new Error('Too many fields');
  for (const line of lines) {
    const match = /^([A-Za-z-]{1,48}): ([^\r\n]{1,950})$/.exec(line);
    const name = match?.[1]?.toLowerCase();
    if (!name || fields.has(name)) throw new Error('Ambiguous envelope');
    fields.set(name,match![2]!);
  }
  return { fields, body: raw.slice(split+4) };
}
function parseLetter(raw: string) {
  const { fields, body } = headers(raw);
  const id = ref(fields.get('message-id') ?? '');
  const sender = fields.get('from') ?? '';
  const recipient = fields.get('reply-to') ?? sender;
  if (fields.get('to') !== inboxAddress || !authors.has(sender) || !token.test(recipient) ||
      !(sender === recipient || sender === 'vera@example.invalid' && recipient === 'support@example.invalid') ||
      ['cc','bcc','resent-to','resent-from'].some(field => fields.has(field))) throw new Error('Ambiguous recipient');
  const refs = fields.get('references')?.split(' ').map(ref) ?? [];
  const parent = fields.has('in-reply-to') ? ref(fields.get('in-reply-to')!) : refs.at(-1);
  if (parent && parent !== refs.at(-1)) refs.push(parent);
  if (refs.length > 32 || new Set([...refs,id]).size !== refs.length + 1) throw new Error('Invalid message chain');
  // The training adapter decodes only a single flat UTF-8 text part. Never walk
  // multipart or HTML trees, load linked content or decode any attachment.
  const plain = fields.get('content-type') === 'text/plain; charset=utf-8' &&
    fields.get('content-transfer-encoding') === '8bit' && !fields.has('content-disposition') && !fields.has('content-id') &&
    !/<(?:html|a|img|script|iframe|object)\b|https?:\/\//i.test(body);
  const text = plain && body.length <= 4000 ? body.trim().replaceAll('\r\n','\n') : '';
  return { id, sender, recipient, refs, subject: fields.get('subject') ?? '', text };
}

type Parsed = ReturnType<typeof parseLetter>;
function message(letter: Parsed, lineage: string[], at: number) {
  const { id, sender, recipient, subject, text } = letter;
  const target = { ...mailbox, mailbox: inboxAddress, from: sender, recipient,
    subject, chain: lineage[0] ?? id, parent: id, references: lineage };
  return commPost.parse({ target, externalId: id, revision: 1, at, author: authors.get(sender), actor: sender.split('@')[0],
    subject, self: false, text: text || 'Нужна ручная проверка. Вложение или неподдерживаемое содержимое не открывалось.',
    kind: text ? 'message' : 'manual' });
}
export function assembleMailbox(records: readonly string[]) {
  const unique = new Map<string,{ letter: Parsed; raw: string; index: number }>();
  const conflicts = new Set<string>();
  const skipped: number[] = [];
  if (records.length > 128) throw new Error('Mailbox page too large');
  records.forEach((raw,index) => {
    try {
      const letter = parseLetter(raw);
      message(letter,letter.refs,postTime);
      const existing = unique.get(letter.id);
      if (existing?.raw === raw) return;
      if (existing) { conflicts.add(letter.id); skipped.push(index); return; }
      unique.set(letter.id,{ letter,raw,index });
    } catch { skipped.push(index); }
  });
  // The position belongs to the transport. A parent received late must never
  // replace the child as the recipient of a reply.
  const resolved = new Map<string,{ lineage: string[]; at: number }>();
  function chain(current: Parsed, seen = new Set<string>()): { lineage: string[]; at: number } {
    if (seen.size > 32 || seen.has(current.id) || conflicts.has(current.id)) throw new Error('Bad chain');
    const cached = resolved.get(current.id);
    if (cached) return cached;
    seen.add(current.id);
    let lineage: string[] = [];
    let at = postTime + (unique.get(current.id)!.index + 10) * 60000;
    for (const id of current.refs) {
      if (seen.has(id) || conflicts.has(id)) throw new Error('Invalid references');
      const prior = unique.get(id);
      if (!prior) { lineage.push(id); continue; }
      const ancestor = chain(prior.letter, new Set(seen));
      let cursor = -1;
      for (const expected of lineage) {
        const position = ancestor.lineage.indexOf(expected);
        if (position <= cursor) throw new Error('Unrelated references');
        cursor = position;
      }
      lineage = [...ancestor.lineage, id];
      at = Math.max(at,ancestor.at+1);
    }
    if (lineage.length > 32) throw new Error('Conversation too deep');
    resolved.set(current.id,{ lineage,at });
    return { lineage,at };
  }
  const accepted = new Map<number,CommPost>();
  for (const { letter, index } of unique.values()) {
    try {
      const { lineage, at } = chain(letter);
      accepted.set(index,message(letter,lineage,at));
    } catch { skipped.push(index); }
  }
  return { accepted, skipped };
}

// TODO(open-question-6) Choose the company mail protocol before adding a network adapter.
export interface LetterFeed {
  history(): number;
  incoming(after: number): number | undefined;
  recover(after: number): number[];
  read(position: number): CommPost | undefined;
}
export function localLetters(): LetterFeed {
  const { accepted } = assembleMailbox(letters);
  return {
    history: () => 1,
    incoming: after => after === 2 || after >= letters.length ? undefined : after + 1,
    recover: after => [after,after+1].filter(value => value <= letters.length),
    read: position => accepted.get(position-1),
  };
}
export function mailPage(after: number, feed: LetterFeed = localLetters()): CommPage | undefined {
  const next = after === 0 ? feed.history() : feed.incoming(after) ?? feed.recover(after).find(position => position > after);
  if (next === undefined) return;
  if (next !== after+1) throw new Error('Missing letter');
  const item = feed.read(next);
  return { next, baseline: !after, posts: item ? [item] : [] };
}
