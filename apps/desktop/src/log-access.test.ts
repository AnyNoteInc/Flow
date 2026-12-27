import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type { Storage } from '@flow/db';
import type { LogLine } from '@flow/shared';
import { visibleLog } from './log-access';

const [open, hidden] = [randomUUID(), randomUUID()];
const db = { runs: { mode: 'live', visible: (id: string) => id === open } } as unknown as Storage;
const line = (value: Partial<LogLine>) => ({ ts: '2026-12-26T10:00:00.000Z', level: 'info', source: 'core', session: randomUUID(), event: 'run.running', msg: 'Строка', ...value }) as LogLine;
const fact = { key: 'b'.repeat(64), at: 1, mode: 'live', actor: 'agents', kind: 'step', duration: 0, channel: 'manual' };

it('keeps the lines of a removed conversation out of the journal and of the support archive', () => {
  expect(visibleLog(db, line({}))).toBe(true);
  expect(visibleLog(db, line({ run: open }))).toBe(true);
  expect(visibleLog(db, line({ run: hidden }))).toBe(false);
  expect(visibleLog(undefined, line({ run: open }))).toBe(false);
  expect(visibleLog(db, line({ event: 'run.progress' }))).toBe(false);
  const record = (patch: object) => visibleLog(db, line({ event: 'activity.record', data: { fact: { ...fact, ...patch } } }));
  expect(record({})).toBe(true);
  expect(record({ runId: open })).toBe(true);
  expect(record({ runId: hidden })).toBe(false);
  expect(record({ mode: 'replay' })).toBe(false);
  // As an older build wrote them: with the audience of a conversation, or before audiences existed.
  expect(record({ audience: 'c'.repeat(64), channel: 'mail', kind: 'sent', itemId: randomUUID() })).toBe(false);
  expect(record({ channel: 'telegram' })).toBe(false);
});
