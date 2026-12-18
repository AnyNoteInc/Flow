import { contextBridge, ipcRenderer } from 'electron';
import {
  events, ipcFailure, ipcReplySchema, requests,
  type EventChannel, type RequestChannel,
} from '@flow/shared';
import { eventChannels, requestChannels } from './channels';

function method(channel: RequestChannel) {
  const reply = ipcReplySchema(requests[channel].result);
  return async (...args: unknown[]) => {
    const result = reply.safeParse(await ipcRenderer.invoke(channel, ...args));
    const response = result.success ? result.data : ipcFailure('INVALID_RESPONSE');
    if (!response.ok) throw new Error(response.error.code + ' — ' + response.error.message);
    return requests[channel].result.type === 'null' ? undefined : response.value;
  };
}

function on(channel: EventChannel, callback: (payload: unknown) => void) {
  if (!eventChannels.includes(channel) || typeof callback !== 'function') {
    throw new Error(ipcFailure('INVALID_REQUEST').error.message);
  }
  const listener = (_event: unknown, payload: unknown) => {
    const message = events[channel].safeParse(payload);
    if (message.success) callback(message.data);
  };
  ipcRenderer.on(channel, listener);
  return () => { ipcRenderer.removeListener(channel, listener); };
}

// Only the static allowlist determines the IPC channel. The renderer gets no generic invoke/send.
type Namespace = { [name: string]: Namespace | ReturnType<typeof method> };
const api: Namespace = {};
for (const channel of requestChannels) {
  const path = channel.split('.');
  const name = path.pop()!;
  let group = api;
  for (const segment of path) {
    group = (group[segment] ??= {}) as Namespace;
  }
  group[name] = method(channel);
}
contextBridge.exposeInMainWorld('flow', { ...api, on });
