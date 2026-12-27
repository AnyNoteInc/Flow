import {
  ipcFailure, Refusal, requests,
  type IpcReply, type RequestArgs, type RequestChannel, type RequestResult,
} from '@flow/shared';
import { isUiDocument } from './ui-protocol';

type Frame = { readonly url: string };
type Sender = { readonly mainFrame: Frame };
type Caller = { readonly sender: Sender; readonly senderFrame: Frame | null };

export type Handlers = {
  [C in RequestChannel]?: (...args: RequestArgs<C>) => RequestResult<C> | Promise<RequestResult<C>>;
};

export async function dispatch<C extends RequestChannel>(
  caller: Caller, trusted: Sender | undefined, handlers: Handlers, channel: C, args: unknown[],
): Promise<IpcReply<unknown>> {
  try {
    if (!trusted || caller.sender !== trusted || caller.senderFrame !== trusted.mainFrame ||
        !isUiDocument(caller.senderFrame.url)) {
      return ipcFailure('FORBIDDEN');
    }
    const request = requests[channel];
    const parsed = request.args.safeParse(args);
    if (!parsed.success) return ipcFailure('INVALID_REQUEST');

    const handler = handlers[channel];
    if (!handler) return ipcFailure('NOT_IMPLEMENTED');
    const value = await handler(...parsed.data as RequestArgs<C>);
    const result = request.result.safeParse(value);
    return result.success ? { ok: true, value: result.data } : ipcFailure('INVALID_RESPONSE');
  } catch (error) {
    if (error instanceof Refusal) return ipcFailure(error.code);
    // Internal exceptions can contain file names, input values or credentials.
    return ipcFailure('INTERNAL_ERROR');
  }
}
