import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { events, type LogIndex, type LogLine, type LogListFilter, type LogQuery, type SettingsValues } from '@flow/shared';
import { logFiles } from './files.js';
import { createRedactor, type Redactor } from './redact.js';

export { createRedactor, type Redactor } from './redact.js';
/** Every folder of FLOW_HOME/logs. A server creates them all: retention lists each one and stops at a missing folder. */
export const logFolders = ['sessions', 'runs', 'codex', 'processes', 'archive'] as const;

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
  // A reader sees a stable file generation even while IPC appends new events.
  function read<T>(operation: () => Promise<T>) {
    const result = pending.then(operation);
    pending = result.then(() => {}, () => {});
    return result;
  }
  const detach = redactor.onChange(() => enqueue(() => files.rebuild()));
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
        const safe = events['log.append'].parse(redactor.clean(line));
        await files.write(safe, JSON.stringify(safe) + '\n');
        options.onLine?.(events['log.append'].parse(redactor.clean(safe)));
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
    attachIndex(index: LogIndex) { enqueue(() => files.rebuild(index)); },
    list: (filter?: LogListFilter) => read(() => files.list(filter?.kind)),
    query: (filter: LogQuery, allow?:(line:LogLine)=>boolean) => read(async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const revision = redactor.revision();
        const rows = await files.query(filter,allow);
        if (revision === redactor.revision()) return rows;
      }
      throw new Error('Правила маскирования обновлены.');
    }),
    visit: (accept: (line: LogLine) => void, selected?: string) => read(() => files.visit(accept, selected)),
    async close() {
      closed = true;
      detach();
      enqueue(() => files.rebuild());
      await pending;
    },
  };
}
export type SessionLogger = ReturnType<typeof createSessionLogger>;
