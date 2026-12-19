import { knownReply } from './comm-replies.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { commDispatch, commReceipt, type CommDispatch, type CommOutcome, type CommTarget } from '@flow/shared';
import { assembleMailbox } from './letters.js';
import letters from './fixtures/letters.json' with { type: 'json' };
import { stateRecord } from './local-record.js';

export function mailDestination(target: CommTarget) {
  if (target.channel !== 'mail') return false;
  return knownReply(target) || [...assembleMailbox(letters).accepted.values()].some(post => isDeepStrictEqual(post.target,target));
}
export function replyBody(text: string) {
  return !/^(?:to|cc|bcc|from|reply-to|message-id|in-reply-to|references|subject|content-[\w-]+|resent-[\w-]+)\s*:/im.test(text);
}
function envelope(input: CommDispatch, at: number) {
  const job = commDispatch.parse(input);
  const { target, text } = job;
  if (target.channel !== 'mail' || !mailDestination(target) || !replyBody(text)) throw new Error('Bad mail target');
  const fingerprint = createHash('sha256').update(JSON.stringify([job,Math.floor(at/1000)])).digest('hex');
  const message = 'answer-' + fingerprint + '@example.invalid';
  const references = [...target.references,target.parent].map(id => '<' + id + '>').join(' ');
  const headers = [
    'Message-ID: <' + message + '>', 'Date: ' + new Date(at).toUTCString(),
    'From: ' + target.mailbox, 'To: ' + target.recipient, 'Subject: Re: ' + target.subject,
    'In-Reply-To: <' + target.parent + '>', 'References: ' + references,
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 8bit',
  ];
  if (headers.some(line => /[\r\n]/.test(line))) throw new Error('Invalid field');
  return { message, eml: [...headers, '', text.replaceAll('\n','\r\n'), ''].join('\r\n') };
}

export function initializeLetters(home: string) {
  for (const [index,body] of letters.entries()) {
    const record = stateRecord(home,'comm-mail-inbox',String(index+1)+'.eml');
    if (record.create(body) === 'unknown' || record.read() !== body) throw new Error('Changed recording');
  }
}
export function emulateReply(home: string, input: CommDispatch, deliver: boolean, time: () => number): CommOutcome {
  const validated = commDispatch.safeParse(input);
  if (!validated.success || !mailDestination(validated.data.target) || !replyBody(input.text)) return deliver ? 'failed' : 'unknown';
  try {
    const { operation, digest, target } = validated.data;
    const record = stateRecord(home,'comm-mail-outbox',operation + '.eml');
    if (deliver && record.create(envelope(input,time()).eml) === 'unknown') return 'unknown';
    const raw = record.read();
    if (!raw) return 'unknown';
    const at = Date.parse(raw.split('\r\n',2)[1]?.slice(6) ?? '');
    const { eml, message } = envelope(input,at);
    if (eml !== raw) return 'unknown';
    return commReceipt.parse({ operation, digest, target, message, at });
  } catch { return 'unknown'; }
}
