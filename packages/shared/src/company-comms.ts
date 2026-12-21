import { z } from 'zod';
import { channelFailure, commDispatch, commPause, commPost, commReceipt, type CommPost, type MessageArea, telegramAnswer, telegramChat, telegramLogin } from './comms.ts';
import { secretName } from './files.ts';
import { exchangeConnection, serviceCheck, telegramConnection, type ServiceConnection } from './services.ts';
import { messageTrigger, referenceName, type MessageTrigger } from './workflows.ts';

// S6-17.5: the process of one mail or messenger connection outside the test profile. The core sends
// it the connection's document without secrets, asks for pages after a position and hands over
// replies the person approved. The position is opaque to the core: it is stored with the posts.
export const channelConnection = z.discriminatedUnion('kind', [exchangeConnection, telegramConnection]);
export const channelPosition = z.string().min(1).max(40_000);
export const channelOutcome = z.union([z.enum(['unknown', 'failed']), commPause, commReceipt]);
const call = { id: z.uuid() };
export const channelRequest = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('channel.config'), connection: channelConnection }),
  z.strictObject({ type: z.literal('channel.read'), ...call, after: channelPosition.nullable() }),
  z.strictObject({ type: z.literal('channel.send'), ...call, job: commDispatch, deliver: z.boolean() }),
  z.strictObject({ type: z.literal('channel.check'), ...call }),
  // Telegram's sign-in (S6-17.5b): the answer goes to TDLib and nowhere else.
  z.strictObject({ type: z.literal('channel.login'), ...call, answer: telegramAnswer.optional() }),
  z.strictObject({ type: z.literal('channel.chats'), ...call }),
  z.strictObject({ type: z.literal('channel.leave'), ...call }),
  // The core's answer to `channel.secret`. A missing secret has no value; a refusal of the keychain is not ok.
  z.strictObject({ type: z.literal('channel.secret'), ...call, ok: z.boolean(), value: z.string().max(16_384).optional() }),
]);
export const channelPage = z.strictObject({ next: channelPosition, more: z.boolean(), posts: z.array(commPost).max(1000) });
export const telegramChats = z.array(telegramChat).max(200);
export const channelReply = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('channel.page'), ...call, page: channelPage }),
  z.strictObject({ type: z.literal('channel.sent'), ...call, outcome: channelOutcome }),
  z.strictObject({ type: z.literal('channel.checked'), ...call, check: serviceCheck }),
  z.strictObject({ type: z.literal('channel.login'), ...call, login: telegramLogin }),
  z.strictObject({ type: z.literal('channel.chats'), ...call, chats: telegramChats }),
  z.strictObject({ type: z.literal('channel.left'), ...call, remote: z.boolean() }),
  z.strictObject({ type: z.literal('channel.failed'), ...call, reason: channelFailure,
    retryAfterSeconds: z.int().min(1).max(86_400).optional() }),
]);
/** What the process says on its own: a new message to read, an edit or a deletion of a message already read, a secret it needs. */
export const channelEvent = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('channel.changed') }),
  z.strictObject({ type: z.literal('channel.revised'), post: commPost }),
  z.strictObject({ type: z.literal('channel.secret'), ...call, action: z.enum(['read', 'write', 'remove']), name: secretName,
    value: z.string().min(1).max(256).optional() }).refine(value => (value.action === 'write') === (value.value !== undefined)),
]);
export type ChannelConnection = z.infer<typeof channelConnection>;
export type ChannelRequest = z.infer<typeof channelRequest>;
export type ChannelReply = z.infer<typeof channelReply>;
export type ChannelPage = z.infer<typeof channelPage>;
export type ChannelEvent = z.infer<typeof channelEvent>;

// The settings' side of the sign-in: a step, or why the process could not answer.
const stopped = z.strictObject({ ok: z.literal(false), reason: channelFailure });
export const telegramSession = z.discriminatedUnion('ok', [z.strictObject({ ok: z.literal(true), login: telegramLogin }), stopped]);
export const telegramSubmit = z.strictObject({ name: referenceName, answer: telegramAnswer });
export const telegramChatList = z.discriminatedUnion('ok', [z.strictObject({ ok: z.literal(true), chats: telegramChats }), stopped]);
/** `remote`: Telegram confirmed the end of the session. Without it the person ends it from another device. */
export const telegramLeft = z.strictObject({ remote: z.boolean() });
export type TelegramSession = z.infer<typeof telegramSession>;
export type TelegramChatList = z.infer<typeof telegramChatList>;

/**
 * S6-17.5c: where a process may take messages from: the whole Inbox of the saved mailbox, or one
 * chosen Telegram chat. The scope names the chat by its id, so a renamed chat stays the same one.
 */
export function companyAreas(connections: readonly ServiceConnection[]): MessageArea[] {
  const area = (source: MessageTrigger['source'], connection: string, scope: string, title: string) =>
    ({ trigger: messageTrigger.parse({ kind: 'message', source, connection, scope }), title });
  return connections.flatMap(item => item.kind === 'exchange' ? [area('mail', item.name, 'inbox', 'Входящие ' + item.mailbox)] :
    item.kind === 'telegram' ? item.chats.map(chat => area('telegram', item.name, 'chat' + chat, item.titles?.[chat] ?? 'Чат ' + chat)) : []);
}
export function companyArea(connections: readonly ServiceConnection[], trigger: MessageTrigger, post?: CommPost) {
  const connection = connections.find(item => item.name === trigger.connection);
  if (!connection || !companyAreas([connection]).some(({ trigger: known }) => known.source === trigger.source && known.scope === trigger.scope)) return false;
  if (!post) return true;
  const { target } = post;
  if (target.channel !== trigger.source || target.connection !== trigger.connection) return false;
  return target.channel === 'mail' ? connection.kind === 'exchange' && target.mailbox === connection.mailbox :
    target.channel === 'telegram' && 'chat' + target.chat === trigger.scope;
}
