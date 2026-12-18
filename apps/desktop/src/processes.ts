import { randomUUID } from 'node:crypto';
import { app, powerSaveBlocker } from 'electron';
import { issueTemplate } from './issue-template';
import { createRunQueue, installCheck, openBridge, rehearsal, type RehearsalOptions, type N8nApi } from '@flow/engine';
import { createPlayback, type OpenReplay } from '@flow/screen';
import type { Storage } from '@flow/db';
import type { Redactor, SessionLogger } from '@flow/logging';
import { createVerification } from './verification';
import { replayTarget, type ComputerUseStatus, type EventChannel, type FlowEvents } from '@flow/shared';
import { replayDelivery } from './delivery';
import { startSentry } from './sentry';
import { keepRunsAwake } from './power';
import type { Handlers } from './gateway';

declare const QA_REPLAY: boolean;
type Publish = <E extends EventChannel>(channel: E, payload: FlowEvents[E]) => void;

export async function createProcesses(db: Storage, logs: SessionLogger, publish: Publish, redactor: Redactor,
  home: string, agent: RehearsalOptions['agent'], computer: () => Promise<ComputerUseStatus>,
  openReplay: OpenReplay) {
  const replay = QA_REPLAY || (!app.isPackaged && process.env.FLOW_CODEX_MODE === 'replay');
  const slots = db.getSettings('codex').slots ?? 1;
  const automated = replay && process.env.FLOW_TEST_SENTRY !== '0';
  let sentry: ReturnType<typeof startSentry> | undefined;
  let shuttingDown = false;
  const playback = createPlayback(
    view => publish('agent.screen', view),
    (view, message) => logs.log('info', 'screen.' + view.state, message, {
      source: 'codex-host', run: view.runId, thread: view.threadId,
    }),
  );
  const checks = createVerification(home, db, replay, computer, playback, openReplay);
  const work = rehearsal({
    home, agent, permission: checks.permission, verify: checks.verify,
    delivery: replay ? replayDelivery(db, checks.checkEvidence) : undefined,
    approval: async (run, result) => {
      if (!replay || !run.event.issue || !result.review || !result.verification) throw new Error('Missing evidence');
      const previous = db.inbox.list({ runId: run.id, status: 'returned' })[0];
      const draft = previous?.content.kind === 'change' ? previous.content.draft :
        'Исправили повторную оплату. Теперь второй клик не создаёт ещё один платёж. Тесты пройдены.';
      for (const value of [result.report, result.review, result.diff, ...result.tests, draft, result.verification.message]) {
        if (redactor.text(value, 32768) !== value) throw new Error('Unsafe evidence');
      }
      db.inbox.create(run.id, {
        kind: 'change', project: run.event.project, issue: run.event.issue.shortId, round: result.round,
        report: result.report, review: result.review, diff: result.diff, tests: result.tests,
        verification: result.verification, draft, target: replayTarget(run.id),
      });
    },
    decision: run => db.inbox.latest(run.id),
  });
  const queue = createRunQueue({ store: db.runs, slots, redactor, ...work });
  const power = keepRunsAwake(powerSaveBlocker, () => logs.log('warn', 'power.failed', 'Не удалось изменить запрет сна'));
  queue.events.on('changed', event => {
    power.changed(event);
    publish('runs.changed', event);
    if (event.status === 'waiting') {
      const [item] = db.inbox.list({ runId: event.id, status: 'pending' });
      if (item) publish('inbox.new', item);
    } else if (['failed', 'interrupted', 'cancelled'].includes(event.status)) {
      playback.invalidate(event.id);
      for (const item of db.inbox.expire(event.id)) publish('inbox.changed', item);
    }
  });
  queue.events.on('step', ({ runId, id, status, kind }) => {
    if (kind === 'develop' && status === 'running') playback.discard(runId);
    publish('run.step', { runId, stepId: id, status });
  });
  queue.events.on('log', ({ run, event, message, thread }) => {
    const level = event.endsWith('.failed') ? 'error' : event.endsWith('.interrupted') ? 'warn' : 'info';
    logs.log(level, event, message, { source: 'engine', run, thread });
  });
  if (replay) queue.recover(['engine-check', 'sentry-fix']);
  const bridge = replay ? await openBridge(queue.perform) : undefined;
  const template = issueTemplate({
    home,
    attach(api, workflow) {
      if (shuttingDown || !automated) throw new Error('Disabled workflow');
      queue.attach(api, workflow);
      sentry = startSentry(home, db, logs, event => queue.enqueue('sentry-fix', event, 3).run.id,
        online => publish('connector.status', { id: 'sentry', status: online ? 'online' : 'offline' }));
    },
    onChange(summary) {
      publish('workflows.changed', summary);
      if (summary.state === 'active') logs.log('info', 'workflow.active', 'Процесс «Разбор ошибок» готов');
      else if (summary.draft || summary.state === 'unavailable') {
        logs.log('warn', 'workflow.' + summary.state, summary.state === 'lastValid' ?
          'Шаблон изменён. Используем последнюю проверенную версию.' : 'Не удалось загрузить процесс «Разбор ошибок».');
      }
    },
  });
  const handlers: Handlers = {
    'workflows.list': () => automated ? [template.summary()] : [],
    'screen.status': id => replay ? playback.status(id) : null,
    'screen.takeover': async id => {
      if (!replay || shuttingDown) throw new Error('Inactive');
      await playback.takeover(id);
      return null;
    },
    'screen.release': async id => {
      if (!replay || shuttingDown) throw new Error('Inactive');
      await playback.release(id);
      return null;
    },
    'inbox.drafts': () => replay ? db.deliveries.drafts() : [],
    'inbox.preview': checks.preview,
    'inbox.list': filter => replay ? db.inbox.list(filter) : [],
    'inbox.decide': async raw => {
      if (!replay || shuttingDown || !sentry) throw new Error('Unavailable workflow');
      if ('patch' in raw && redactor.text(raw.patch, 2000) !== raw.patch) throw new Error('Sensitive text');
      const pending = db.inbox.get(raw.id);
      if (raw.decision === 'approve') {
        if (pending.status !== 'pending' || pending.version !== raw.version || pending.digest !== raw.digest) {
          throw new Error('Stale approval');
        }
        await checks.checkEvidence(pending);
        if (shuttingDown || !sentry) throw new Error('Unavailable workflow');
      }
      if (raw.decision === 'edit') db.inbox.decide(raw);
      else queue.resume(pending.runId, () => db.inbox.decideAndResume(raw));
      const item = db.inbox.get(raw.id);
      publish('inbox.changed', item);
      if (pending.content.kind === 'computer') {
        logs.log('info', 'inbox.computer.' + raw.decision, raw.decision === 'approve' ?
          'Доступ к тестовому окну разрешён' : 'Доступ к тестовому окну отклонён',
        { run: item.runId, thread: pending.content.threadId });
        return null;
      }
      logs.log('info', 'inbox.' + raw.decision, {
        approve: 'Изменения одобрены', reject: 'Изменения отклонены',
        return: 'Отправлено на доработку', edit: 'Черновик ответа изменён',
      }[raw.decision], { run: item.runId });
      return null;
    },
    'runs.list': () => replay ? db.runs.list() : [],
    'runs.get': id => {
      if (!replay) throw new Error('Disabled workflow');
      return { ...db.runs.detail(id), delivery: db.deliveries.read(id) };
    },
    'runs.start': async ({ workflowId, priority }) => {
      if (workflowId === 'sentry-fix' && sentry && !shuttingDown) return { runId: await sentry.sample() };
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
    resize: queue.resize,
    configChanged() { if (!shuttingDown && automated) void template.refresh(); },
    screenClosed() {
      const run = playback.heldBy();
      if (run && !shuttingDown && db.runs.get(run).status === 'running') queue.cancel(run);
    },
    engine: {
      slots, bridge: bridge?.credentials,
      async onReady(api: N8nApi) {
        if (!replay || shuttingDown) return;
        const check = await installCheck(api);
        if (shuttingDown) return;
        queue.connect(api, [check]);
        if (automated) await template.connect(api);
      },
      onDisconnect() {
        template.disconnect();
        void sentry?.close();
        sentry = undefined;
        queue.disconnect();
      },
    },
    async close() {
      shuttingDown = true;
      template.disconnect();
      const stopping = sentry?.close();
      sentry = undefined;
      try { await Promise.all([queue.close(), stopping]); }
      finally { power.close(); await bridge?.close(); }
    },
  };
}
