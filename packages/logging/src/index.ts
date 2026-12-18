import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { events, type LogLine, type LogListFilter, type LogQuery, type SettingsValues } from '@flow/shared';
import { logFiles } from './files.js';
import { createRedactor, type Redactor } from './redact.js';

export { createRedactor, type Redactor } from './redact.js';

interface Options {
  onLine?: (line: LogLine) => void;
  onError?: () => void;
  redactor?: Redactor;
  now?: () => Date;
  maxBytes?: number;
  settings?: SettingsValues;
  deferRetention?: boolean;
}

type Context = Partial<Pick<LogLine, 'source' | 'thread' | 'run' | 'data'>>;

export function createSessionLogger(home: string, options: Options = {}) {
  const session = randomUUID();
  const now = options.now ?? (() => new Date());
  const redactor = options.redactor ?? createRedactor();
  const files = logFiles(home, session, options.maxBytes ?? 5 * 1024 * 1024, redactor);
  let seq = 0;
  let retentionDays = options.deferRetention ? undefined : options.settings?.logRetentionDays ?? 30;
  let closed = false;
  let pending = Promise.resolve();
  let lastDay: string | undefined;
  function enqueue(job: () => Promise<void>) {
    pending = pending.then(job).catch(() => options.onError?.());
  }
  const logger = pino({
    level: options.settings?.logLevel ?? 'info',
    base: null, timestamp: false,
    formatters: { level: level => ({ level }) },
  }, {
    write(json: string) {
      const parsed = events['log.append'].safeParse(JSON.parse(json));
      if (!parsed.success) { options.onError?.(); return; }
      const line = parsed.data;
      const day = line.ts.slice(0, 10);
      const keep = retentionDays;
      if (keep && lastDay !== day) {
        lastDay = day;
        enqueue(() => files.prune(new Date(line.ts), keep));
      }
      enqueue(async () => {
        await files.write(line, json);
        options.onLine?.(line);
      });
    },
  });

  function log(level: LogLine['level'], event: string, msg: string, context: Context = {}) {
    if (closed || !logger.isLevelEnabled(level)) return;
    const clean = redactor.clean({ source: 'core', ...context, event, msg });
    if (!clean || typeof clean !== 'object') return;
    logger[level]({ ...clean, ts: now().toISOString(), seq: ++seq, session });
  }

  return {
    session, log,
    configure(values: SettingsValues) {
      if (values.logLevel) logger.level = values.logLevel;
      if (values.logRetentionDays) retentionDays = values.logRetentionDays;
    },
    async list(filter?: LogListFilter) {
      await pending;
      return filter?.kind && filter.kind !== 'session' ? [] : files.list();
    },
    async query(filter: LogQuery) {
      await pending;
      return files.query(filter);
    },
    async close() {
      closed = true;
      await pending;
    },
  };
}
export type SessionLogger = ReturnType<typeof createSessionLogger>;
