import { z } from 'zod';

// Only send known messages across IPC. Exception and validation details can contain secrets.
const messages = {
  FORBIDDEN: 'Доступ к действию запрещён.',
  INVALID_REQUEST: 'Некорректные параметры запроса.',
  INVALID_RESPONSE: 'Некорректный ответ приложения.',
  NOT_IMPLEMENTED: 'Действие пока недоступно.',
  INTERNAL_ERROR: 'Не удалось выполнить действие.',
} as const;

export type IpcErrorCode = keyof typeof messages;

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
