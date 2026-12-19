import { createHash } from 'node:crypto';

// Metadata only. The offline probe has no dlopen, client factory or credentials.
type Sample = { version: string; bytes: Uint8Array };
export function tdlibProbe(pin: string, sha256: string | null, file: Sample | null, secureStorage: boolean) {
  const reason = !pin || pin === 'TODO' ? 'unpinned' : !file ? 'missing' : file.version !== pin ? 'version' :
    !sha256 || createHash('sha256').update(file.bytes).digest('hex') !== sha256 ? 'checksum' :
    !secureStorage ? 'storage' : 'offline';
  return { reason, native: false, login: false } as const;
}

// Narrow contract for a local recording. Keep 64-bit identifiers as strings.
export type TelegramMessage = {
  _: 'message'; id: string; chat_id: string; date: number;
  sender_id: { _: 'messageSenderUser'; user_id: string };
  content: { _: 'messageText'; text: { _: 'formattedText'; text: string } };
  is_outgoing: boolean;
};
export type TelegramUpdate =
  | { _: 'updateNewMessage'; message: TelegramMessage }
  | { _: 'updateMessageContent'; chat_id: string; message_id: string; new_content: TelegramMessage['content'] }
  | { _: 'updateDeleteMessages'; chat_id: string; message_ids: string[]; is_permanent: boolean };

export interface RecordedTdl {
  on(event: 'update', receive: (value: TelegramUpdate) => void): void;
  invoke(request: { _: 'getChatHistory'; chat_id: string; limit: number }): Promise<{ _: 'messages'; messages: TelegramMessage[] }>;
  close(): Promise<void>;
}

export function recordedTdl(recording: readonly TelegramUpdate[]) {
  let closed = false;
  let listener: ((update: TelegramUpdate) => void) | undefined;
  let index = 0;
  const history = new Map<string,TelegramMessage>();
  const client: RecordedTdl = {
    on(event,receive) {
      if (closed || event !== 'update' || listener) throw new Error('Unavailable session');
      listener = receive;
    },
    async invoke(request) {
      if (closed || request._ !== 'getChatHistory' || !Number.isSafeInteger(request.limit) ||
          request.limit < 1 || request.limit > 50) throw new Error('Unavailable history');
      const messages = [...history.values()].filter(m => m.chat_id === request.chat_id).slice(-request.limit);
      return { _: 'messages', messages: structuredClone(messages) };
    },
    async close() { closed = true; listener = undefined; history.clear(); },
  };
  function advance() {
    if (closed || !listener) throw new Error('Inactive session');
    const value = recording[index++];
    if (!value) return false;
    if (value._ === 'updateNewMessage') {
      const m = value.message;
      history.set(m.chat_id + ':' + m.id, structuredClone(m));
    } else if (value._ === 'updateMessageContent') {
      const m = history.get(value.chat_id + ':' + value.message_id);
      if (m) m.content = structuredClone(value.new_content);
    } else if (value.is_permanent) {
      for (const id of value.message_ids) history.delete(value.chat_id + ':' + id);
    }
    listener(structuredClone(value));
    return true;
  }
  return { client, advance };
}
