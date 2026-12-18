import { randomUUID } from 'node:crypto';
import { app, powerSaveBlocker } from 'electron';
import { createRunQueue, installCheck, openBridge, type N8nApi } from '@flow/engine';
import type { Storage } from '@flow/db';
import type { Redactor, SessionLogger } from '@flow/logging';
import type { EventChannel, FlowEvents } from '@flow/shared';
import { keepRunsAwake } from './power';
import type { Handlers } from './gateway';

declare const QA_REPLAY: boolean;
type Publish = <E extends EventChannel>(channel: E, payload: FlowEvents[E]) => void;

export async function createProcesses(db: Storage, logs: SessionLogger, publish: Publish, redactor: Redactor) {
  const replay = QA_REPLAY || (!app.isPackaged && process.env.FLOW_CODEX_MODE === 'replay');
  const slots = db.getSettings('codex').slots ?? 1;
  const queue = createRunQueue({
    store: db.runs, slots, redactor,
    execute: async () => { throw new Error('No process nodes available'); },
  });
  const power = keepRunsAwake(powerSaveBlocker, () => logs.log('warn', 'power.failed', 'Не удалось изменить запрет сна'));
  queue.events.on('changed', event => {
    power.changed(event);
    publish('runs.changed', event);
  });
  queue.events.on('step', ({ runId, id, status }) => publish('run.step', { runId, stepId: id, status }));
  queue.events.on('log', ({ run, event, message, thread }) => {
    const level = event.endsWith('.failed') ? 'error' : event.endsWith('.interrupted') ? 'warn' : 'info';
    logs.log(level, event, message, { source: 'engine', run, thread });
  });
  if (replay) queue.recover(['engine-check']);
  const bridge = replay ? await openBridge(queue.perform) : undefined;
  const handlers: Handlers = {
    'runs.list': () => replay ? db.runs.list() : [],
    'runs.get': id => {
      if (!replay) throw new Error('Disabled workflow');
      return db.runs.detail(id);
    },
    'runs.start': ({ workflowId, priority }) => {
      if (!replay || workflowId !== 'engine-check') throw new Error('Disabled workflow');
      const { run } = queue.enqueue(workflowId, {
        source: 'manual', key: randomUUID(), title: 'Проверка движка', project: 'demo', time: new Date().toISOString(),
      }, priority);
      return { runId: run.id };
    },
    'runs.cancel': id => {
      if (!replay) throw new Error('Disabled workflow');
      queue.cancel(id);
      return null;
    },
  };
  return {
    handlers,
    engine: {
      slots, bridge: bridge?.credentials,
      async onReady(api: N8nApi) {
        if (replay) queue.connect(api, [await installCheck(api)]);
      },
      onDisconnect: () => queue.disconnect(),
    },
    async close() {
      try { await queue.close(); }
      finally { power.close(); await bridge?.close(); }
    },
  };
}
