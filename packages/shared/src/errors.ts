import { z } from 'zod';

// Only send known messages across IPC. Exception and validation details can contain secrets.
const messages = {
  FORBIDDEN: 'Доступ к действию запрещён.',
  INVALID_REQUEST: 'Некорректные параметры запроса.',
  INVALID_RESPONSE: 'Некорректный ответ приложения.',
  NOT_IMPLEMENTED: 'Действие пока недоступно.',
  CONFLICT: 'Данные изменились. Обновите их и повторите.',
  INTERNAL_ERROR: 'Не удалось выполнить действие.',
} as const;

export type IpcErrorCode = keyof typeof messages;

/** A refusal the window may know the kind of. Every other exception crosses IPC as INTERNAL_ERROR. */
export class Refusal extends Error {
  readonly code: 'CONFLICT' | 'INVALID_REQUEST';
  constructor(code: Refusal['code']) {
    super(messages[code]);
    this.code = code;
  }
}
/** Whether a call of `window.flow` failed because somebody changed the same data first. */
export function isConflict(error: unknown) { return error instanceof Error && error.message.startsWith('CONFLICT'); }

export const ipcErrorSchema = z.strictObject({
  code: z.enum(Object.keys(messages) as IpcErrorCode[]),
  message: z.literal(Object.values(messages)),
}).refine(({ code, message }) => messages[code] === message);

export type IpcError = z.infer<typeof ipcErrorSchema>;
export type IpcReply<T> = { ok: true; value: T } | { ok: false; error: IpcError };

export function ipcFailure(code: IpcErrorCode) {
  return { ok: false, error: { code, message: messages[code] } } as const;
}

export function ipcReplySchema<T extends z.ZodType>(result: T) {
  return z.discriminatedUnion('ok', [
    z.strictObject({ ok: z.literal(true), value: result }),
    z.strictObject({ ok: z.literal(false), error: ipcErrorSchema }),
  ]);
}
