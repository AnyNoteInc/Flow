import sax from 'sax';
import { createHash } from 'node:crypto';
import {
  commDispatch, commPost, commReceipt, commText, commThreadRef, ewsCursor, referenceOf, serviceCheck,
  type CommDispatch, type CommOutcome, type CommPost, type ExchangeConnection, type ServiceCheck,
} from '@flow/shared';
import { RetryLater } from './batches.js';
import { ApiFailure } from './company-api.js';
import { replyBody } from './local-mail.js';

// Exchange Server of the company over EWS (S6-10, decisions.md#s6-10). A transport posts one SOAP
// envelope to the connection's EWS address; Chromium's network stack signs it in, so neither the
// password nor the Kerberos ticket is ever seen here. This module builds envelopes and reads answers.
export interface EwsResponse { status: number; headers: Record<string, string | undefined>; body: string }
export type EwsTransport = (envelope: string) => Promise<EwsResponse>;

// ---- XML ------------------------------------------------------------------------------------
export interface XmlNode { name: string; attrs: Record<string, string>; children: XmlNode[]; text: string }
const incompatible = () => new ApiFailure('incompatible');
/** A small tree of the answer. No DTD, no entities beyond XML's own, no processing instructions. */
export function parseXml(xml: string): XmlNode {
  if (xml.length > 8 * 1024 * 1024) throw incompatible();
  const root: XmlNode = { name: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  let count = 0;
  const parser = sax.parser(true, { xmlns: false });
  parser.onerror = () => { throw incompatible(); };
  parser.ondoctype = () => { throw incompatible(); };
  parser.onprocessinginstruction = instruction => { if (instruction.name !== 'xml') throw incompatible(); };
  parser.onopentag = tag => {
    if (++count > 50000 || stack.length > 64) throw incompatible();
    const node: XmlNode = { name: tag.name.slice(tag.name.indexOf(':') + 1), attrs: tag.attributes, children: [], text: '' };
    stack.at(-1)!.children.push(node);
    stack.push(node);
  };
  parser.onclosetag = () => { stack.pop(); };
  parser.ontext = parser.oncdata = text => { stack.at(-1)!.text += text; };
  parser.write(xml).close();
  if (stack.length !== 1 || root.children.length !== 1) throw incompatible();
  return root.children[0]!;
}
const child = (node: XmlNode | undefined, ...path: string[]) =>
  path.reduce<XmlNode | undefined>((at, name) => at?.children.find(item => item.name === name), node);
const children = (node: XmlNode | undefined, name: string) => node?.children.filter(item => item.name === name) ?? [];
const textOf = (node: XmlNode | undefined, ...path: string[]) => child(node, ...path)?.text;

const invalidXml = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;
export function xmlText(value: string) {
  if (invalidXml.test(value)) throw new Error('Invalid XML text');
  return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]!);
}
export function envelope(body: string) {
  return '<?xml version="1.0" encoding="utf-8"?>' +
    '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"' +
    ' xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"' +
    ' xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages">' +
    '<soap:Header><t:RequestServerVersion Version="Exchange2013"/></soap:Header>' +
    '<soap:Body>' + body + '</soap:Body></soap:Envelope>';
}

// ---- Errors ---------------------------------------------------------------------------------
/** The sync state is no longer valid on the server: the reader starts a new baseline. */
export class SyncReset extends Error { constructor() { super('EWS sync state reset'); } }
function backOff(detail: XmlNode | undefined) {
  const value = children(child(detail, 'MessageXml'), 'Value').find(item => item.attrs.Name === 'BackOffMilliseconds')?.text;
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 ? Math.min(3600, Math.max(1, Math.ceil(ms / 1000))) : 60;
}
function failure(code: string | undefined, detail?: XmlNode): Error {
  switch (code) {
    case 'ErrorServerBusy': return new RetryLater(backOff(detail));
    case 'ErrorInvalidSyncStateData': case 'ErrorInvalidSyncStateDataToken': return new SyncReset();
    case 'ErrorAccessDenied': case 'ErrorImpersonateUserDenied': case 'ErrorImpersonationDenied':
    case 'ErrorItemNotAccessible': case 'ErrorSendAsDenied': return new ApiFailure('permissions');
    case 'ErrorNonExistentMailbox': case 'ErrorFolderNotFound': case 'ErrorItemNotFound': return new ApiFailure('address');
    case 'ErrorIrresolvableConflict': case 'ErrorStaleObject': return new ApiFailure('conflict');
    case 'ErrorMailboxStoreUnavailable': case 'ErrorMailboxMoveInProgress': case 'ErrorConnectionFailed':
    case 'ErrorInternalServerTransientError': case 'ErrorTimeoutExpired': return new ApiFailure('unavailable');
    default: return incompatible();
  }
}
function retryAfter(value: string | undefined) {
  const seconds = Number(value?.trim());
  return Number.isInteger(seconds) && seconds > 0 ? Math.min(3600, seconds) : undefined;
}

/** One SOAP call. Returns the soap:Body of a well-formed answer, or throws what went wrong. */
async function exchange(transport: EwsTransport, body: string) {
  const response = await transport(envelope(body));
  const { status } = response;
  if (status === 401) throw new ApiFailure('credentials', status);
  if (status === 403) throw new ApiFailure('permissions', status);
  if (status === 404 || (status >= 300 && status < 400)) throw new ApiFailure('address', status);
  if (status === 429 || status === 503) {
    const seconds = retryAfter(response.headers['retry-after']);
    if (seconds) throw new RetryLater(seconds);
  }
  let root: XmlNode;
  try { root = parseXml(response.body); } catch {
    // A sign-in page or a portal at the address is not Exchange.
    throw new ApiFailure(status >= 500 ? 'unavailable' : 'address', status);
  }
  const soap = root.name === 'Envelope' ? child(root, 'Body') : undefined;
  if (!soap) throw new ApiFailure('address', status);
  const fault = child(soap, 'Fault');
  if (fault) throw failure(textOf(fault, 'detail', 'ResponseCode'), child(fault, 'detail'));
  if (status !== 200) throw new ApiFailure(status >= 500 ? 'unavailable' : 'incompatible', status);
  return { root, soap };
}
function responses(soap: XmlNode, operation: string) {
  const list = child(soap, operation + 'Response', 'ResponseMessages')?.children;
  if (!list?.length) throw incompatible();
  return list;
}
const failed = (message: XmlNode) => message.attrs.ResponseClass === 'Error';
const codeOf = (message: XmlNode) => textOf(message, 'ResponseCode');
function ok(message: XmlNode) {
  if (failed(message)) throw failure(codeOf(message), message);
  return message;
}

// ---- Shared pieces of requests ----------------------------------------------------------------
type Folder = 'inbox' | 'drafts' | 'sentitems';
const folderId = (id: Folder, mailbox: string) =>
  `<t:DistinguishedFolderId Id="${id}"><t:Mailbox><t:EmailAddress>${xmlText(mailbox)}</t:EmailAddress></t:Mailbox></t:DistinguishedFolderId>`;
const field = (uri: string) => `<t:FieldURI FieldURI="${uri}"/>`;
/** The delivery mark: a named property the user does not see, the key of one approved reply. */
const marker = '<t:ExtendedFieldURI DistinguishedPropertySetId="PublicStrings" PropertyName="FlowDelivery" PropertyType="String"/>';
/** PR_SENT_REPRESENTING_SMTP_ADDRESS: the sender's SMTP address when From carries an Exchange DN. */
const senderSmtp = '<t:ExtendedFieldURI PropertyTag="0x5D02" PropertyType="String"/>';
const itemIdPattern = /^[A-Za-z0-9+/=_-]{1,512}$/;
function itemId(node: XmlNode | undefined) {
  const id = child(node, 'ItemId');
  const value = id?.attrs.Id ?? '';
  const changeKey = id?.attrs.ChangeKey;
  if (!itemIdPattern.test(value) || (changeKey !== undefined && !itemIdPattern.test(changeKey))) throw incompatible();
  return { id: value, changeKey };
}
const extended = (node: XmlNode, test: (uri: Record<string, string>) => boolean) =>
  textOf(children(node, 'ExtendedProperty').find(item => test(child(item, 'ExtendedFieldURI')?.attrs ?? {})), 'Value');
const time = (value: string | undefined) => {
  const at = Date.parse(value ?? '');
  if (!Number.isFinite(at)) throw incompatible();
  return at;
};

// ---- Message ids -------------------------------------------------------------------------------
// Replies carry the Internet message ids of the letters they answer. Ids that fit Flow's thread
// reference are kept as they are; others are carried in base64url, so a reply can still name them.
// Ids too long for that become a hash: such a letter is shown, and answered in Outlook.
const carried = '@flow.invalid';
const bracketed = /^<([\x21-\x3B\x3D\x3F-\x7E]{1,995})>$/;
export function messageRef(header: string | undefined) {
  const raw = header?.trim() ?? '';
  const inner = bracketed.exec(raw)?.[1];
  if (!inner) return;
  if (!inner.endsWith(carried) && commThreadRef.safeParse(inner).success) return inner;
  const encoded = 'b' + Buffer.from(raw).toString('base64url') + carried;
  if (commThreadRef.safeParse(encoded).success) return encoded;
  return 'h' + createHash('sha256').update(raw).digest('hex').slice(0, 40) + carried;
}
/** The header form of a reference, or nothing when only a hash of it is known. */
export function messageHeader(ref: string) {
  if (!ref.endsWith(carried)) return '<' + ref + '>';
  if (!ref.startsWith('b')) return;
  const raw = Buffer.from(ref.slice(1, -carried.length), 'base64url').toString();
  return bracketed.test(raw) && messageRef(raw) === ref ? raw : undefined;
}
function headerRefs(value: string | undefined) {
  return (value?.match(/<[^<>\s]{1,995}>/g) ?? []).slice(-64).map(messageRef).filter((ref): ref is string => !!ref);
}

// ---- Text ------------------------------------------------------------------------------------
function cut(text: string, max: number) {
  if (text.length <= max) return text;
  let out = '';
  for (const char of text) {
    if (out.length + char.length > max - 1) break;
    out += char;
  }
  return out.trimEnd() + '…';
}
const link = /\b(?:[a-z][a-z0-9+.-]*:\/\/|mailto:|www\.)\S+/gi;
function line(value: string | undefined, fallback: string) {
  const text = cut((value ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(link, '[ссылка]')
    .replace(/\{\{|\$\{/g, '{ ').replace(/\s+/g, ' ').trim(), 180);
  return text && commText.safeParse(text).success && !text.includes('://') ? text : fallback;
}
const history = [
  /^-{2,}\s*(?:Original Message|Forwarded message|Исходное сообщение|Пересылаемое сообщение)\s*-{2,}$/i,
  /^_{10,}$/,
  /^On .{1,200} wrote:$/, /^.{1,200} (?:пишет|написал|написала|написал\(а\)):$/,
];
/** The letter's own words: the quoted history, links and invisible characters are left out. */
export function mailText(raw: string | undefined, attachments: boolean) {
  const lines = (raw ?? '').replace(/\r\n?/g, '\n').replace(/[\p{Zl}\p{Zp}]/gu, '\n').replace(/\t/g, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, char => char === '\n' ? char : '').split('\n').map(item => item.trimEnd());
  const end = lines.findIndex((item, index) => history.some(pattern => pattern.test(item)) ||
    (/^(?:From|От):\s/.test(item) && /^(?:Sent|Date|Отправлено|Дата):\s/.test(lines[index + 1] ?? '')));
  const own = (end < 0 ? lines : lines.slice(0, end)).filter(item => !item.startsWith('>')).join('\n')
    .replace(link, '[ссылка]').replace(/\{\{|\$\{/g, '{ ').replace(/\n{3,}/g, '\n\n').trim();
  const note = attachments ? 'Во вложении есть файлы. «Поток» их не открывал.' : '';
  const text = [cut(own, 3800), note].filter(Boolean).join('\n\n');
  return text && commText.safeParse(text).success ? text : undefined;
}

// ---- Reading the inbox -------------------------------------------------------------------------
const shown = [
  'item:ItemClass', 'item:Subject', 'item:DateTimeReceived', 'item:Body', 'item:HasAttachments', 'item:InReplyTo',
  'message:From', 'message:ReplyTo', 'message:InternetMessageId', 'message:References',
].map(field).join('') + senderSmtp;
const addressOf = (mailbox: XmlNode | undefined, fallback?: string) => {
  const routing = textOf(mailbox, 'RoutingType') ?? 'SMTP';
  const value = routing.toUpperCase() === 'SMTP' ? textOf(mailbox, 'EmailAddress') : fallback;
  return value?.trim().toLowerCase();
};
const manualText = 'Нужна ручная проверка. Текст письма не показан, откройте его в Outlook.';

/** A letter of the inbox as Flow's conversation post, or nothing for what is not a letter to answer. */
export function letterPost(connection: Pick<ExchangeConnection, 'name' | 'mailbox'>, item: XmlNode): CommPost | undefined {
  const itemClass = textOf(item, 'ItemClass') ?? '';
  if (item.name !== 'Message' || !/^IPM\.Note(?:\.|$)/i.test(itemClass) || /^IPM\.Note\.Rules\./i.test(itemClass)) return;
  const from = addressOf(child(item, 'From', 'Mailbox'), extended(item, uri => uri.PropertyTag?.toLowerCase() === '0x5d02'));
  const id = messageRef(textOf(item, 'InternetMessageId'));
  if (!from || !id || from === connection.mailbox.toLowerCase()) return;
  const replyTo = children(child(item, 'ReplyTo'), 'Mailbox').map(mailbox => addressOf(mailbox));
  const recipient = replyTo.length === 1 && replyTo[0] ? replyTo[0] : from;
  const references = headerRefs(textOf(item, 'References'));
  const parent = messageRef(textOf(item, 'InReplyTo')) ?? references.at(-1);
  if (parent && parent !== references.at(-1)) references.push(parent);
  const lineage = [...new Set(references)].filter(ref => ref !== id);
  const kept = lineage.length > 32 ? [lineage[0]!, ...lineage.slice(-31)] : lineage;
  const subject = line(textOf(item, 'Subject'), 'Без темы');
  const smime = /^IPM\.Note\.SMIME/i.test(itemClass);
  const text = smime ? undefined : mailText(textOf(item, 'Body'), textOf(item, 'HasAttachments') === 'true');
  const local = from.split('@')[0]!;
  const post = (body: string, kind: 'message' | 'manual') => commPost.safeParse({
    target: { channel: 'mail', connection: connection.name, mailbox: connection.mailbox, from, recipient,
      subject, chain: kept[0] ?? id, parent: id, references: kept },
    externalId: id, revision: 1, at: time(textOf(item, 'DateTimeReceived')),
    author: line(textOf(item, 'From', 'Mailbox', 'Name'), line(local, 'Отправитель')), actor: referenceOf(local, 'sender'),
    subject, self: false, text: body, kind,
  });
  // A letter that cannot be answered from Flow still shows up, as one to answer by hand.
  const answerable = replyTo.length <= 1 && !!messageHeader(id);
  const result = text && answerable ? post(text, 'message') : undefined;
  if (result?.success) return result.data;
  const fallback = post(smime ? 'Письмо зашифровано или подписано S/MIME. Откройте его в Outlook.' : manualText, 'manual');
  return fallback.success ? fallback.data : undefined;
}

export interface MailboxPage {
  /** Save it once the posts are stored; the next read starts here. */
  next: string;
  /** Still recording what was already in the inbox: nothing is posted yet. */
  baseline: boolean;
  more: boolean;
  posts: CommPost[];
  /** Items of the page that are not letters to show: meeting requests, reports, deleted meanwhile. */
  skipped: number;
  /** The server no longer knew the saved state, and a new baseline started. */
  reset: boolean;
}
export function exchangeMailbox(connection: Pick<ExchangeConnection, 'name' | 'mailbox'>, transport: EwsTransport) {
  const inbox = folderId('inbox', connection.mailbox);
  async function sync(state: string, max: number) {
    const { soap } = await exchange(transport, '<m:SyncFolderItems><m:ItemShape><t:BaseShape>IdOnly</t:BaseShape></m:ItemShape>' +
      `<m:SyncFolderId>${inbox}</m:SyncFolderId>` + (state ? `<m:SyncState>${xmlText(state)}</m:SyncState>` : '') +
      `<m:MaxChangesReturned>${max}</m:MaxChangesReturned><m:SyncScope>NormalItems</m:SyncScope></m:SyncFolderItems>`);
    const [message] = responses(soap, 'SyncFolderItems');
    ok(message!);
    const next = textOf(message, 'SyncState') ?? '';
    const last = textOf(message, 'IncludesLastItemInRange');
    if (last !== 'true' && last !== 'false') throw incompatible();
    const created = children(child(message, 'Changes'), 'Create').map(change => change.children[0]).filter(Boolean) as XmlNode[];
    if (created.length > max) throw incompatible();
    return { next, last: last === 'true', created };
  }
  async function items(ids: string[]) {
    if (!ids.length) return [];
    const { soap } = await exchange(transport, `<m:GetItem><m:ItemShape><t:BaseShape>IdOnly</t:BaseShape><t:BodyType>Text</t:BodyType>` +
      `<t:AdditionalProperties>${shown}</t:AdditionalProperties></m:ItemShape><m:ItemIds>` +
      ids.map(id => `<t:ItemId Id="${xmlText(id)}"/>`).join('') + '</m:ItemIds></m:GetItem>');
    const list = responses(soap, 'GetItem');
    if (list.length !== ids.length) throw incompatible();
    // A letter deleted between the two requests is simply gone; any other error keeps the cursor.
    return list.flatMap(message => failed(message) && codeOf(message) === 'ErrorItemNotFound' ? [] : child(ok(message), 'Items')?.children ?? []);
  }
  return {
    async read(cursor: string | null): Promise<MailboxPage> {
      const saved = ewsCursor.safeParse(cursor);
      const phase = saved.success ? saved.data[0] : 'b';
      const state = saved.success ? saved.data.slice(2) : '';
      let page;
      try { page = await sync(state, phase === 'b' ? 512 : 50); } catch (error) {
        if (!(error instanceof SyncReset)) throw error;
        return { next: 'b:', baseline: true, more: true, posts: [], skipped: 0, reset: true };
      }
      if (phase === 'b') {
        const next = ewsCursor.safeParse((page.last ? 's:' : 'b:') + page.next);
        if (!next.success) throw incompatible();
        return { next: next.data, baseline: true, more: !page.last, posts: [], skipped: page.created.length, reset: false };
      }
      const next = ewsCursor.safeParse('s:' + page.next);
      if (!next.success) throw incompatible();
      const letters = page.created.filter(node => node.name === 'Message');
      const read = await items(letters.map(node => itemId(node).id));
      const posts = read.map(item => letterPost(connection, item)).filter((post): post is CommPost => !!post)
        .sort((a, b) => a.at - b.at || a.externalId.localeCompare(b.externalId));
      return { next: next.data, baseline: false, more: !page.last, posts, skipped: page.created.length - posts.length, reset: false };
    },
  };
}

// ---- Replies -----------------------------------------------------------------------------------
/** The key a reply carries in its delivery mark: one approved text of one operation. */
export const deliveryMark = (job: Pick<CommDispatch, 'operation' | 'digest'>) => job.operation + ':' + job.digest;
export const replySubject = (subject: string) => /^(?:re|ответ|отв)\s*:/i.test(subject) ? subject : 'Re: ' + subject;
const sameWords = (a: string, b: string) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();
const pause = (seconds: number, now: number) => ({ retryAt: now + seconds * 1000 });

/**
 * Sends one reply that the inbox approved, or tells what became of it. Nothing is written before
 * `deliver`. The reply is first saved to Drafts with its delivery mark, read back and compared with
 * the approved text, then sent by its ChangeKey: a draft edited in Outlook in between is not sent.
 * A retry finds the reply by the mark, in Sent Items or in Drafts, and never sends it twice.
 */
export async function exchangeReply(connection: Pick<ExchangeConnection, 'name' | 'mailbox'>, transport: EwsTransport,
  input: CommDispatch, deliver: boolean, now = Date.now()): Promise<CommOutcome> {
  const valid = commDispatch.safeParse(input);
  const job = valid.success ? valid.data : undefined;
  const target = job?.target.channel === 'mail' ? job.target : undefined;
  const parent = target && messageHeader(target.parent);
  if (!job || !target || target.connection !== connection.name || target.mailbox !== connection.mailbox ||
      !replyBody(job.text) || !parent) return deliver ? 'failed' : 'unknown';
  const key = deliveryMark(job);
  const subject = replySubject(target.subject);
  async function find(folder: Folder) {
    const { soap } = await exchange(transport, '<m:FindItem Traversal="Shallow"><m:ItemShape><t:BaseShape>IdOnly</t:BaseShape>' +
      `<t:AdditionalProperties>${field('message:InternetMessageId')}${field('item:DateTimeSent')}</t:AdditionalProperties></m:ItemShape>` +
      '<m:IndexedPageItemView MaxEntriesReturned="2" Offset="0" BasePoint="Beginning"/>' +
      `<m:Restriction><t:IsEqualTo>${marker}<t:FieldURIOrConstant><t:Constant Value="${xmlText(key)}"/></t:FieldURIOrConstant></t:IsEqualTo></m:Restriction>` +
      `<m:ParentFolderIds>${folderId(folder, connection.mailbox)}</m:ParentFolderIds></m:FindItem>`);
    const [message] = responses(soap, 'FindItem');
    const found = child(ok(message!), 'RootFolder', 'Items')?.children ?? [];
    if (found.length > 1) throw new ApiFailure('conflict');
    return found[0];
  }
  const receipt = (item: XmlNode) => {
    const message = messageRef(textOf(item, 'InternetMessageId'));
    const at = Date.parse(textOf(item, 'DateTimeSent') ?? '');
    const parsed = commReceipt.safeParse({ operation: job.operation, digest: job.digest, target, message, at });
    return parsed.success ? parsed.data : 'unknown';
  };
  let sending = false, accepted = false;
  try {
    const sent = await find('sentitems');
    if (sent) return receipt(sent);
    if (!deliver) return 'unknown';
    let draft = await find('drafts');
    if (!draft) {
      const references = [...target.references, target.parent].map(messageHeader).filter(Boolean).join(' ');
      const { soap } = await exchange(transport, '<m:CreateItem MessageDisposition="SaveOnly">' +
        `<m:SavedItemFolderId>${folderId('drafts', connection.mailbox)}</m:SavedItemFolderId><m:Items><t:Message>` +
        `<t:Subject>${xmlText(subject)}</t:Subject><t:Body BodyType="Text">${xmlText(job.text)}</t:Body>` +
        `<t:InReplyTo>${xmlText(parent)}</t:InReplyTo><t:ExtendedProperty>${marker}<t:Value>${xmlText(key)}</t:Value></t:ExtendedProperty>` +
        `<t:ToRecipients><t:Mailbox><t:EmailAddress>${xmlText(target.recipient)}</t:EmailAddress></t:Mailbox></t:ToRecipients>` +
        `<t:From><t:Mailbox><t:EmailAddress>${xmlText(connection.mailbox)}</t:EmailAddress></t:Mailbox></t:From>` +
        `<t:References>${xmlText(references)}</t:References></t:Message></m:Items></m:CreateItem>`);
      const [message] = responses(soap, 'CreateItem');
      draft = child(ok(message!), 'Items', 'Message');
    }
    // What goes out is what was approved: read the draft back and send exactly that version of it.
    const { soap } = await exchange(transport, '<m:GetItem><m:ItemShape><t:BaseShape>IdOnly</t:BaseShape><t:BodyType>Text</t:BodyType>' +
      `<t:AdditionalProperties>${['item:Subject', 'item:Body', 'item:InReplyTo', 'message:ToRecipients', 'message:CcRecipients',
        'message:BccRecipients'].map(field).join('')}${marker}</t:AdditionalProperties></m:ItemShape>` +
      `<m:ItemIds><t:ItemId Id="${xmlText(itemId(draft).id)}"/></m:ItemIds></m:GetItem>`);
    const [message] = responses(soap, 'GetItem');
    const saved = child(ok(message!), 'Items', 'Message');
    if (!saved) throw incompatible();
    const { id, changeKey } = itemId(saved);
    const to = children(child(saved, 'ToRecipients'), 'Mailbox').map(mailbox => addressOf(mailbox));
    if (!changeKey || textOf(saved, 'Subject') !== subject || !sameWords(textOf(saved, 'Body') ?? '', job.text) ||
        textOf(saved, 'InReplyTo') !== parent || to.length !== 1 || to[0] !== target.recipient.toLowerCase() ||
        children(child(saved, 'CcRecipients'), 'Mailbox').length || children(child(saved, 'BccRecipients'), 'Mailbox').length ||
        extended(saved, uri => uri.PropertyName === 'FlowDelivery') !== key) return 'failed';
    sending = true;
    const sentAnswer = await exchange(transport, '<m:SendItem SaveItemToFolder="true"><m:ItemIds>' +
      `<t:ItemId Id="${xmlText(id)}" ChangeKey="${xmlText(changeKey)}"/></m:ItemIds>` +
      `<m:SavedItemFolderId>${folderId('sentitems', connection.mailbox)}</m:SavedItemFolderId></m:SendItem>`);
    const [answered] = responses(sentAnswer.soap, 'SendItem');
    // Only Exchange's own "busy" to this very request means that the letter stayed a draft.
    if (codeOf(answered!) === 'ErrorServerBusy') sending = false;
    ok(answered!);
    accepted = true;
    // Exchange files the letter in Sent Items a moment later; until then the outcome is unknown,
    // and the next check finds it there by the mark.
    const filed = await find('sentitems');
    return filed ? receipt(filed) : 'unknown';
  } catch (error) {
    // S6-15: a pause after the letter may have gone out must not read as "not sent": a second approval would send it again.
    if (error instanceof RetryLater && !sending) return pause(error.seconds, now);
    if (sending) return !accepted && error instanceof ApiFailure && error.kind === 'conflict' ? 'failed' : 'unknown';
    if (error instanceof ApiFailure && (error.kind === 'unreachable' || error.kind === 'unavailable')) return pause(60, now);
    return deliver ? 'failed' : 'unknown';
  }
}

// ---- Check ------------------------------------------------------------------------------------
/** «Проверить подключение»: the address answers as Exchange, the sign-in works, the folders are open. */
export async function checkExchange(connection: Pick<ExchangeConnection, 'name' | 'mailbox'>, transport: EwsTransport,
  now = Date.now()): Promise<ServiceCheck> {
  const done = (result: ServiceCheck['result'], subject?: string) =>
    serviceCheck.parse({ name: connection.name, result, checkedAt: new Date(now).toISOString(), ...(subject && { subject }) });
  const folders: Folder[] = ['inbox', 'drafts', 'sentitems'];
  try {
    const { root, soap } = await exchange(transport, '<m:GetFolder><m:FolderShape><t:BaseShape>IdOnly</t:BaseShape></m:FolderShape>' +
      `<m:FolderIds>${folders.map(folder => folderId(folder, connection.mailbox)).join('')}</m:FolderIds></m:GetFolder>`);
    if (!child(root, 'Header', 'ServerVersionInfo')) return done('address');
    const list = responses(soap, 'GetFolder');
    if (list.length !== folders.length) return done('incompatible');
    for (const [index, message] of list.entries()) {
      if (!failed(message)) continue;
      const error = failure(codeOf(message), message);
      return done(error instanceof ApiFailure && error.kind === 'permissions' ? 'permissions' :
        error instanceof ApiFailure && error.kind === 'address' ? 'address' : 'incompatible', folders[index]);
    }
    return done('ok');
  } catch (error) {
    if (error instanceof RetryLater) return done('unreachable');
    if (!(error instanceof ApiFailure)) return done('incompatible');
    switch (error.kind) {
      case 'address': case 'certificate': case 'credentials': case 'permissions': case 'unreachable': return done(error.kind);
      case 'unavailable': return done('unreachable');
      default: return done('incompatible');
    }
  }
}

// ---- Sign-in ----------------------------------------------------------------------------------
/** What Chromium asks when the server wants a password (Electron's `app#login`). */
export interface LoginChallenge { url: string; isProxy: boolean; scheme: string; host: string; port: number }
/**
 * Whom to answer a sign-in request with: the connection's user and the reference of its password,
 * only for the connection's own EWS address and scheme. A proxy, another host, another path or a
 * weaker scheme gets nothing. Negotiate signs in with the Mac's Kerberos ticket and never asks.
 */
export function exchangeLogin(connection: Pick<ExchangeConnection, 'ews' | 'auth'>, challenge: LoginChallenge) {
  const { auth } = connection;
  if (auth.scheme === 'negotiate' || challenge.isProxy || challenge.scheme.toLowerCase() !== auth.scheme) return;
  if (!URL.canParse(challenge.url)) return;
  const endpoint = new URL(connection.ews);
  const asked = new URL(challenge.url);
  if (asked.href !== endpoint.href || challenge.host.toLowerCase() !== endpoint.hostname ||
      challenge.port !== Number(endpoint.port || 443)) return;
  return { user: auth.user, password: auth.password };
}

/** A transport over a fetch of Chromium's stack (`net.fetch` of a utility process): no redirects. */
export type EwsFetch = (url: string, init: { method: 'POST'; headers: Record<string, string>; body: string;
  redirect: 'manual'; signal: AbortSignal }) => Promise<Response>;
export function ewsTransport(connection: Pick<ExchangeConnection, 'ews'>, fetcher: EwsFetch,
  options: { timeoutMs?: number; maxBytes?: number } = {}): EwsTransport {
  const { timeoutMs = 30000, maxBytes = 8 * 1024 * 1024 } = options;
  return async body => {
    const signal = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await fetcher(connection.ews, { method: 'POST', redirect: 'manual', signal, body,
        headers: { 'content-type': 'text/xml; charset=utf-8', accept: 'text/xml' } });
    } catch (error) {
      const text = String((error as Error)?.message);
      // Chromium cancels a redirect: the address is not EWS, and nothing is sent anywhere else.
      throw new ApiFailure(/ERR_CERT|ERR_SSL|certificate/i.test(text) ? 'certificate' : /redirect/i.test(text) ? 'address' : 'unreachable');
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for await (const chunk of response.body ?? []) {
        size += chunk.byteLength;
        if (size > maxBytes) throw incompatible();
        chunks.push(chunk);
      }
    } catch (error) {
      if (error instanceof ApiFailure) throw error;
      throw new ApiFailure('unreachable');
    }
    const headers: Record<string, string | undefined> = {};
    response.headers.forEach((value, name) => { headers[name.toLowerCase()] = value; });
    return { status: response.status, headers, body: Buffer.concat(chunks).toString('utf8') };
  };
}
