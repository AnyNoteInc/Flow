import { randomUUID } from 'node:crypto';
import { retainedActivity, type RetainedActivity, type Storage } from '@flow/db';
import { activityLabels, type LogLine, type ScreenView } from '@flow/shared';
import type { SessionLogger } from '@flow/logging';
import type { Handlers } from './gateway';

// Only confirmed transfers change the clock. A failed interruption leaves
// the current owner in place. A cancelled human interval is never agent work.
export function screenClock(record: Storage['activity']['record'], now = Date.now) {
  let current: { thread: string; since: number | null } | undefined;
  return ({ runId, threadId, state }: Pick<ScreenView, 'runId' | 'threadId' | 'state'>) => {
    const time = now();
    if (state === 'running' && !current) {
      current = { thread: threadId, since: time };
      return;
    }
    if (!current || current.thread !== threadId) return;
    if (state === 'running' && current.since === null) {
      current.since = time;
      record('screen.release', runId);
    } else if (state === 'paused' && current.since !== null) {
      record('screen.use', runId, Math.max(0, time - current.since));
      current.since = null;
      record('screen.takeover', runId);
    } else if (state === 'done' || state === 'stopped') {
      if (current.since !== null) record('screen.use', runId, Math.max(0, time - current.since));
      current = undefined;
    }
  };
}

export function activityService(db: Storage, logs: SessionLogger, changed: () => void) {
  const store = db.activity;
  const writing = new Set<string>();
  const screen = screenClock(store.record);
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  const zone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone;
  function sync(history: RetainedActivity[] = [], full = false) {
    clearTimeout(timer);
    timer = undefined;
    const updated = store.refresh(zone(), history, full);
    if (!updated) return;
    for (const fact of store.unlinked()) {
      if (writing.has(fact.key)) continue;
      writing.add(fact.key);
      logs.log('info', 'activity.record', activityLabels[fact.kind], { data: { fact } });
    }
    if (!closed) changed();
  }
  function failed() {
    logs.log('warn', 'activity.failed', 'Не удалось обновить карту активности');
  }
  function schedule() {
    if (timer || closed) return;
    timer = setTimeout(() => {
      try { sync(); } catch { failed(); }
    }, 80);
    timer.unref();
  }
  const handlers: Handlers = {
    'activity.query': input => {
      if (timer) sync();
      return store.query(input);
    },
    'activity.day': async input => {
      if (timer) sync();
      const sessions = new Set((await logs.list()).map(item => item.id));
      return store.day(input, sessions);
    },
  };
  return {
    handlers, schedule,
    async start() {
      const history: RetainedActivity[] = [];
      try {
        if (!store.recovered()) {
          await logs.visit(line => {
            const item = retainedActivity(line, db.runs.mode);
            if (item) history.push(item);
          });
        }
        sync(history, true);
        store.markRecovered();
      } catch {
        // Recovery is best-effort. Local workflows, Inbox and storage must
        // remain available even if one copy of the history is damaged.
        failed();
        try { sync([], true); } catch { failed(); }
      }
    },
    daily() {
      try { sync([], true); } catch { failed(); }
    },
    screen(view: ScreenView) {
      try { screen(view); } catch { failed(); }
    },
    message() {
      try { store.record('chat.message', randomUUID()); schedule(); } catch { failed(); }
    },
    written(line: LogLine) {
      const entry = retainedActivity(line, db.runs.mode);
      if (!entry) return;
      writing.delete(entry.fact.key);
      store.linked(line);
    },
    close() {
      closed = true;
      sync();
    },
  };
}
