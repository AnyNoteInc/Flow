import { EventEmitter } from 'node:events';
import { z } from 'zod';
import { createRedactor, type Redactor } from '@flow/logging';
import type { RunOrigin, RunStore, StepReport } from '@flow/db';
import {
  commChannel, queueControl, type QueueControl, graphStepLabels, sameRevision, type GraphRevision, executionId, slotCount, nodeRequest, nodeResult, type NodeRequest, type NodeResult, type ProcessEvent,
  type ReplyOutcome, type RunStep, type RunSummary, type StepKind, type WorkflowId,
} from '@flow/shared';
import type { N8nApi } from './api.js';
import type { InstalledWorkflow } from './workflow.js';

type Terminal = 'failed' | 'cancelled' | 'interrupted' | 'completed';
type Client = Pick<N8nApi, 'request' | 'webhook' | 'resume' | 'port'>;
/** The longest full answer kept for a step: fifty letters with their summaries fit. */
const outputLimit = 64 * 1024;
interface QueueEvents {
  capacity: [];
  changed: [RunSummary];
  step: [RunStep];
  log: [{ run: string; event: string; message: string; thread?: string; stepId?: string; model?: string }];
}
export interface StepContext {
  run: RunSummary;
  request: NodeRequest;
  signal: AbortSignal;
  previous: RunStep[];
}
export interface RunOptions {
  store: RunStore;
  slots: number;
  interval?: number;
  redactor?: Redactor;
  canRun?: (run: RunSummary) => boolean;
  authorize?: (context: StepContext) => boolean;
  execute: (ctx: StepContext) => Promise<{ result: NodeResult; meta?: StepReport }>;
  cleanup?: (run: RunSummary) => Promise<void>;
  recoveryIds?: () => Promise<Set<string>>;
  validateCompletion?: (run: RunSummary, steps: RunStep[]) => boolean;
  /**
   * S7-09: a run whose n8n execution waits on a browser step goes on after a restart. `recoverable` keeps it from being
   * interrupted; `reopen` gives the address that resumes it on the engine now running, or nothing to interrupt it.
   */
  recoverable?: (run: RunSummary) => boolean;
  reopen?: (run: RunSummary, port: number) => Promise<string | undefined>;
}
const launched = z.object({ executionId });
const history = z.object({ id: executionId, workflowId: z.string(), status: z.enum([
  'new', 'running', 'waiting', 'success', 'error', 'canceled', 'crashed', 'unknown',
]) });
const stepLabels: Record<StepKind, string> = {
  ...graphStepLabels, dispatch: 'Запуск в n8n', checkout: 'Подготовка рабочей копии', develop: 'Разработка',
  review: 'Ревью', permission: 'Доступ к браузеру', verify: 'Проверка интерфейса', approval: 'Одобрение', decision: 'Решение',
  publish: 'Создание MR', draft: 'Черновик ответа', cleanup: 'Удаление рабочей копии',
};
const pausing = new Set<StepKind>(['communicate', 'approval', 'permission', 'wait', 'browser']);
const outcomes = {
  queued: 'Прогон в очереди', running: 'Прогон запущен', waiting: 'Ожидаем решения во «Входящих»',
  interrupted: 'Связь с движком прервалась', completed: 'Прогон завершён', failed: 'Прогон завершён с ошибкой',
  cancelled: 'Прогон отменён',
};

const transitions: Record<StepKind, readonly StepKind[]> = {
  communicate: [], collect: [], agent: [], wait: [], compose: [], browser: [],
  dispatch: ['checkout'], checkout: ['develop'], develop: ['review', 'approval'],
  review: ['develop', 'permission', 'verify'], permission: ['verify'], verify: ['approval'], approval: ['decision'],
  decision: ['develop', 'publish', 'cleanup'], publish: ['draft'], draft: ['cleanup'], cleanup: [],
};

async function confirm(client: Client, execution: string, workflow: string) {
  const record = history.parse(await client.request('GET', 'executions/' + execution));
  if (record.id !== execution || record.workflowId !== workflow) throw new Error('Execution mismatch');
  return record;
}
async function stopConfirmed(client: Client, execution: string, workflow: string) {
  const record = await confirm(client, execution, workflow);
  if (['running', 'new', 'waiting'].includes(record.status)) {
    await client.request('POST', 'executions/' + execution + '/stop', {});
  }
}

export type RunAdmission = RunOrigin & { canStart?: () => boolean };

interface Lease {
  workflow: InstalledWorkflow;
  controller: AbortController;
  dispatched: Promise<void>;
  handling?: Promise<unknown>;
  resumeUrl?: string;
  messageAck?: {step:string;node:string;outcome:NodeResult['outcome']};
  response?: ReplyOutcome;
  checking?: boolean;
  failures: number;
  lastChecked?: number;
}

export function createRunQueue(options: RunOptions) {
  const { store } = options;
  let slots = slotCount.parse(options.slots);
  const redactor = options.redactor ?? createRedactor();
  const events = new EventEmitter<QueueEvents>();
  const admissions = new Map<string, () => boolean>();
  const leases = new Map<string, Lease>();
  const workflows = new Map<WorkflowId, InstalledWorkflow>();
  const cleaning = new Set<Promise<void>>();
  const draining = new Set<string>();
  /** Runs a restart left waiting on a browser step: they are reopened once the engine is back. */
  const kept = new Set<string>();
  let api: Client | undefined;
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  let pumping = false;
  let resizing = false;
  let reserved = 0;
  let enabled = false;

  function changed(run: RunSummary) {
    events.emit('changed', run);
    const reply = run.status === 'waiting' && store.activeStep(run.id)?.kind === 'wait';
    events.emit('log', { run: run.id, event: 'run.' + run.status, message: reply ?
      (commChannel.safeParse(run.event.source).success ? 'Ожидаем ответа в беседе' : 'Ожидаем ответа в MR') : outcomes[run.status] });
  }
  function emitStep(step: RunStep) {
    events.emit('step', step);
    const suffix = step.status === 'running' ? 'начало' : step.status === 'completed' ? 'готово' : 'остановлено';
    events.emit('log', { run: step.runId, stepId: step.id, model: step.model ?? undefined, event: 'step.' + step.kind + '.' + step.status,
      thread: step.threadId ?? undefined, message: stepLabels[step.kind] + ' · ' + (step.summary ??
        (step.status === 'waiting' ? 'ожидание' : suffix)) });
  }
  function cancel(id: string, revision?: number) {
    if (closed || (!leases.has(id) && !workflows.has(store.get(id).workflowId) && !store.get(id).version)) {
      throw new Error('Disabled workflow');
    }
    finish(id, 'cancelled', revision);
  }
  function finish(id: string, status: Terminal, revision?: number) {
    const result = store.finish(id, status, revision);
    if (!result) return;
    const lease = leases.get(id);
    admissions.delete(id);
    leases.delete(id);
    // Reserve a slot through cleanup only if this run actually owned it.
    // An aborted queued job or an archived approval must not block other graphs.
    if (result.occupied) draining.add(id);
    lease?.controller.abort();
    const binding = store.binding(id);
    const client = api;
    const stop = status !== 'completed' && lease && binding.executionId && client &&
      binding.workflow && lease.workflow.id === binding.workflow
      ? stopConfirmed(client, binding.executionId, binding.workflow).catch(() => undefined)
      : undefined;
    const pending = (async () => {
      await Promise.allSettled([lease?.handling, lease?.dispatched, stop]);
      try { await options.cleanup?.(result.run); }
      catch { events.emit('log', { run: id, event: 'cleanup.failed', message: 'Не удалось очистить рабочую копию' }); }
    })();
    cleaning.add(pending);
    void pending.finally(() => {
      cleaning.delete(pending);
      const released = draining.delete(id);
      pump();
      if (released && !closed) events.emit('capacity');
    });
    if (result.step) emitStep(result.step);
    changed(result.run);
  }

  async function dispatch(run: RunSummary, client: Client, lease: Lease) {
    const { id } = run;
    const installed = lease.workflow;
    if (options.canRun?.(run) === false) {
      finish(id, 'cancelled');
      return;
    }
    if (!sameRevision(installed.version, run.version)) throw new Error('Unknown workflow');
    const binding = store.binding(id);
    if (binding.executionId) {
      if (!lease.resumeUrl || binding.workflow !== installed.id) throw new Error('Lost resume state');
      const url = lease.resumeUrl;
      lease.resumeUrl = undefined;
      lease.messageAck = undefined;
      const response = lease.response;
      if (response) await client.resume(binding.executionId, url, id, response);
      else await client.resume(binding.executionId, url, id);
    } else {
      const authorize = admissions.get(id);
      admissions.delete(id);
      if ((authorize && !authorize()) || (run.version && !installed.canStart?.())) throw new Error('Expired workflow');
      const step = store.begin(id, 'dispatch');
      emitStep(step);
      const response = await client.webhook('webhook/' + installed.path, { runId: id, event: run.event });
      const execution = launched.parse(response).executionId;
      await confirm(client, execution, installed.id);
      if (lease.controller.signal.aborted) {
        await stopConfirmed(client, execution, installed.id).catch(() => undefined);
        return;
      }
      store.bind(id, execution, installed.id);
      emitStep(store.complete(step.id));
    }
  }

  function pump() {
    if (pumping || resizing || closed || !enabled || !api) return;
    pumping = true;
    try {
      for (;;) {
        const ready = new Set([...workflows.keys(), ...[...leases.values()].map(item => item.workflow.name)]);
        const run = store.claim(slots - draining.size - reserved, [...ready]);
        if (!run) break;
        const existing = leases.get(run.id);
        const workflow = existing?.workflow ?? workflows.get(run.workflowId);
        if (!workflow || !sameRevision(run.version, workflow.version)) { finish(run.id, 'interrupted'); continue; }
        const lease: Lease = existing ?? {
          workflow, controller: new AbortController(), failures: 0, dispatched: Promise.resolve(),
        };
        leases.set(run.id, lease);
        changed(run);
        if (lease.controller.signal.aborted) continue;
        lease.dispatched = dispatch(run, api, lease).catch(() => {
          if (!lease.controller.signal.aborted) finish(run.id, 'failed');
        });
      }
    } finally { pumping = false; }
  }

  async function perform(payload: NodeRequest, transport?: AbortSignal): Promise<NodeResult> {
    const request = nodeRequest.parse(payload);
    const id = request.runId;
    const lease = leases.get(id);
    if (!lease) throw new Error('Inactive run');
    await lease.dispatched;
    lease.controller.signal.throwIfAborted();
    const run = store.get(id);
    const binding = store.binding(id);
    if (request.kind==='communicate' && lease.messageAck) {
      const active=store.activeStep(id),ack=lease.messageAck;
      if (request.preview || request.response || !lease.resumeUrl || request.resumeUrl!==lease.resumeUrl ||
          request.nodeId!==ack.node || active?.id!==ack.step || active.nodeId!==ack.node ||
          active.kind!=='communicate' || !['running','waiting'].includes(run.status) ||
          request.executionId!==binding.executionId || binding.workflow!==lease.workflow.id ||
          !sameRevision(run.version,lease.workflow.version) || options.canRun?.(run)!==true)
        throw new Error('Expired message request');
      return {runId:id,outcome:ack.outcome};
    }
    if (lease.handling || run.status !== 'running' || binding.executionId !== request.executionId ||
        binding.workflow !== lease.workflow.id || !sameRevision(run.version, lease.workflow.version) ||
        run.workflowId === 'engine-check') throw new Error('Unexpected step');
    if (request.preview || request.response !== lease.response) throw new Error('Unexpected response');
    const pauses = pausing.has(request.kind);
    const resumable = !!request.resumeUrl?.startsWith('http://127.0.0.1:' + api?.port + '/webhook-waiting/' + request.executionId + '?signature=');
    if ((pauses || request.resumeUrl) && !resumable) throw new Error('Invalid resume endpoint');
    const previous = store.detail(id).steps;
    const context = { run, request, signal: lease.controller.signal, previous };
    const last = previous.at(-1);
    const expectedApproval = request.kind === 'approval' && lease.workflow.approvalSteps?.includes(previous.length) === true;
    const allowed = run.version ? (!!request.nodeId || expectedApproval) && options.authorize?.(context) === true :
      transitions[last?.kind ?? 'dispatch'].includes(request.kind) &&
        (options.authorize?.(context) ?? !['decision', 'publish', 'draft'].includes(request.kind));
    if (!last || last.status !== 'completed' || !allowed) {
      throw new Error('Transition refused');
    }
    transport?.throwIfAborted();
    const step = store.begin(id, request.kind, request.nodeId);
    emitStep(step);
    const task = Promise.resolve().then(async () => {
      lease.controller.signal.throwIfAborted();
      const { result, meta } = await options.execute(context);
      lease.controller.signal.throwIfAborted();
      const output = nodeResult.parse(result);
      if (output.diff) output.diff = redactor.text(output.diff, 32768);
      if (output.report) output.report = redactor.text(output.report);
      if (id !== output.runId) throw new Error('Run mismatch');
      lease.response = undefined;
      if (request.kind==='communicate') {
        if (output.report || output.diff || output.outcome!=='next') throw new Error('Unexpected message response');
        lease.messageAck={step:step.id,node:request.nodeId!,outcome:output.outcome};
      }
      // S8-06: an agent step parks only when a call it asked for waits for the person.
      if (output.outcome === 'waiting' && (request.kind !== 'agent' || !resumable)) throw new Error('Unexpected wait');
      if (output.outcome === 'waiting' || pauses && !(request.kind === 'permission' && output.outcome === 'skipped')) lease.resumeUrl = request.resumeUrl;
      else emitStep(store.complete(step.id, {
        model: meta?.model && redactor.text(meta.model, 256), threadId: meta?.threadId && redactor.text(meta.threadId, 256),
        summary: meta?.summary && redactor.text(meta.summary, outputLimit).slice(0, 500),
        output: meta?.output && redactor.text(meta.output, outputLimit), owner: meta?.owner,
      }));
      return output;
    });
    lease.handling = task;
    const lost = () => { if (!lease.controller.signal.aborted) finish(id, 'interrupted'); };
    transport?.addEventListener('abort', lost, { once: true });
    try { return await task; }
    catch (error) {
      if (!lease.controller.signal.aborted) finish(id, 'failed');
      throw error;
    } finally {
      transport?.removeEventListener('abort', lost);
      lease.handling = undefined;
    }
  }

  async function check(id: string, lease: Lease, client: Client) {
    if (lease.checking || lease.handling || lease.controller.signal.aborted) return;
    lease.checking = true;
    const dispatched = lease.dispatched;
    try {
      await dispatched;
      if (lease.controller.signal.aborted || lease.handling || dispatched !== lease.dispatched) return;
      const run = store.get(id);
      if (run.status === 'queued' || (run.status === 'waiting' && Date.now() - (lease.lastChecked ?? 0) < 5000)) return;
      lease.lastChecked = Date.now();
      const binding = store.binding(id);
      if (!binding.executionId) return;
      const record = await confirm(client, binding.executionId, binding.workflow!);
      if (lease.controller.signal.aborted || lease.handling || dispatched !== lease.dispatched) return;
      lease.failures = 0;
      switch (record.status) {
        case 'waiting':
          if (store.get(id).status === 'running' && lease.resumeUrl) {
            emitStep(store.wait(id));
            changed(store.get(id));
            pump();
          }
          break;
        case 'success': {
          const done = !store.activeStep(id) && (options.validateCompletion?.(run, store.detail(id).steps) ?? true);
          finish(id, done ? 'completed' : 'failed');
          break;
        }
        case 'canceled': finish(id, 'cancelled'); break;
        case 'error': finish(id, 'failed'); break;
        case 'crashed': case 'unknown': finish(id, 'interrupted'); break;
      }
    } catch {
      if (!lease.controller.signal.aborted && dispatched === lease.dispatched && ++lease.failures >= 4) finish(id, 'interrupted');
    } finally { lease.checking = false; }
  }

  async function reconcile() {
    const client = api;
    if (!client) return;
    await Promise.all([...leases].map(([id, lease]) => check(id, lease, client)));
    await Promise.allSettled(cleaning);
  }
  function keeps(run: RunSummary) {
    const binding = store.binding(run.id);
    return !!run.version && !!binding.executionId && !!binding.workflow && options.recoverable?.(run) === true;
  }
  // The execution is the one n8n still holds: its copy of the workflow is the one the run was bound to, not a new import.
  async function reopen(client: Client) {
    for (const id of [...kept]) {
      kept.delete(id);
      try {
        const run = store.get(id);
        const binding = store.binding(id);
        if (!run.version || !binding.executionId || !binding.workflow) continue;
        if (!['running', 'waiting'].includes(run.status)) {
          // Cancelled while the engine was away: its execution still waits in n8n.
          await stopConfirmed(client, binding.executionId, binding.workflow).catch(() => undefined);
          continue;
        }
        const url = await options.reopen?.(run, client.port);
        if (api !== client || closed) { kept.add(id); return; }
        if (!['running', 'waiting'].includes(store.get(id).status)) {
          await stopConfirmed(client, binding.executionId, binding.workflow).catch(() => undefined);
          continue;
        }
        // A lease on the bound copy lets finish() stop the waiting execution when the run cannot go on.
        leases.set(id, { workflow: { id: binding.workflow, path: '', name: run.workflowId, version: run.version },
          controller: new AbortController(), failures: 0, dispatched: Promise.resolve() });
        if (!url || !url.startsWith('http://127.0.0.1:' + client.port + '/webhook-waiting/' +
            binding.executionId + '?signature=')) { finish(id, 'interrupted'); continue; }
        leases.get(id)!.resumeUrl = url;
        events.emit('log', { run: id, event: 'run.recovered', message: 'Прогон продолжен после перезапуска' });
        changed(store.get(id));
      } catch { finish(id, 'interrupted'); }
    }
    pump();
  }
  function disconnect() {
    api = undefined;
    clearInterval(timer);
    for (const run of [...store.stranded(), ...store.unstarted()]) {
      if (!leases.has(run.id) && !workflows.has(run.workflowId)) continue;
      // n8n keeps a browser step's execution waiting in its own database: the run goes on when the engine is back.
      const lease = leases.get(run.id);
      if (lease && !lease.handling && keeps(run)) {
        leases.delete(run.id);
        lease.controller.abort();
        kept.add(run.id);
        continue;
      }
      finish(run.id, 'interrupted');
    }
    workflows.clear();
    admissions.clear();
  }
  return {
    events, perform, reconcile,
    overview(scope?:Parameters<RunStore['overview']>[1]) {
      const count=scope ? [...draining].filter(id=>store.visible(id,scope)).length : draining.size;
      return { ...store.overview(undefined,scope), slots, draining:count + reserved };
    },
    reserveMaintenance() {
      if (closed || resizing) return;
      const { totals, paused } = store.overview();
      if (paused || totals.queued || totals.running + reserved + draining.size >= slots) return;
      reserved++;
      events.emit('capacity');
      let released = false;
      return () => {
        if (released) return;
        released = true;
        reserved--;
        pump();
        if (!closed) events.emit('capacity');
      };
    },
    control(input: QueueControl) {
      if (closed) throw new Error('Inactive queue');
      const command = queueControl.parse(input);
      if (command.kind === 'cancel') {
        cancel(command.runId, command.revision);
        return;
      }
      store.control(command);
      pump();
      events.emit('capacity');
    },
    occupancy() {
      const active = store.active();
      return { slots, draining: [...draining], queued: store.queued(),
        running: active.filter(run => run.status === 'running'), waiting: active.filter(run => run.status === 'waiting') };
    },
    async recover(allowed: WorkflowId[]) {
      if (api) throw new Error('Already online');
      const stranded = new Set<string>();
      for (const run of [...store.stranded(), ...store.unstarted()]) if (run.version || allowed.includes(run.workflowId)) {
        if (keeps(run)) { kept.add(run.id); continue; }
        stranded.add(run.id);
        finish(run.id, 'interrupted');
      }
      await Promise.allSettled(cleaning);
      // A second crash can occur after the terminal DB transaction and
      // before cleanup. Only retry owned fixtures of known terminal runs.
      if (!options.recoveryIds || !options.cleanup) return;
      for (const id of await options.recoveryIds()) {
        if (stranded.has(id)) continue;
        let run: RunSummary;
        try { run = store.get(id); } catch { continue; }
        if (!allowed.includes(run.workflowId) || !run.finishedAt) continue;
        try { await options.cleanup(run); }
        catch { events.emit('log', { run: id, event: 'cleanup.failed', message: 'Не удалось очистить рабочую копию' }); }
      }
    },
    connect(client: Client, available: InstalledWorkflow[]) {
      if (closed || api || !available.length) throw new Error('Cannot attach engine');
      for (const entry of available) workflows.set(entry.name, entry);
      enabled = true;
      api = client;
      timer = setInterval(() => { void reconcile(); }, options.interval ?? 400);
      timer.unref();
      pump();
      void reopen(client);
    },
    async resize(limit: number, apply: () => Promise<void>) {
      if (closed || resizing) throw new Error('Cannot resize queue');
      slotCount.parse(limit);
      resizing = true;
      try {
        await apply();
        slots = limit;
        events.emit('capacity');
      } finally {
        resizing = false;
        pump();
      }
    },
    attach(client: Client, workflow: InstalledWorkflow) {
      if (closed || !enabled || api !== client || workflows.has(workflow.name)) throw new Error('Stale workflow registration');
      workflows.set(workflow.name, workflow);
      pump();
    },
    disconnect,
    detach(client: Client, workflow: InstalledWorkflow) {
      if (api !== client || workflows.get(workflow.name)?.id !== workflow.id) return;
      workflows.delete(workflow.name);
      for (const run of store.unstarted()) if (run.workflowId === workflow.name) finish(run.id, 'interrupted');
    },
    enqueue(workflow: WorkflowId, event: ProcessEvent, priority = 0, version?: GraphRevision, origin?: RunAdmission) {
      if (closed || !enabled || (api && !workflows.has(workflow)) || !sameRevision(version, workflows.get(workflow)?.version)) throw new Error('Unavailable workflow');
      if (redactor.text(event.key) !== event.key || redactor.text(event.project) !== event.project) {
        throw new Error('Unsafe event identifier');
      }
      const record = store.enqueue(workflow, { ...event, title: redactor.text(event.title, 320) }, priority, version, origin);
      if (record.created) {
        if (origin?.canStart) admissions.set(record.run.id, origin.canStart);
        changed(record.run);
        pump();
      }
      return record;
    },
    resumeWait(ref: { runId: string; executionId: string; stepId: string; nodeId: string; version: GraphRevision }, outcome: ReplyOutcome) {
      const { runId: id, executionId, stepId, nodeId, version } = ref;
      const lease = leases.get(id);
      const binding = store.binding(id);
      if (!api || closed || !lease?.resumeUrl || lease.response || lease.controller.signal.aborted ||
          lease.workflow.id !== binding.workflow || executionId !== binding.executionId ||
          !sameRevision(lease.workflow.version, version) || !sameRevision(store.get(id).version, version) ||
          store.activeStep(id)?.nodeId !== nodeId) throw new Error('Inactive reply');
      const step = store.resolveWait(id, stepId, outcome);
      lease.response = outcome;
      emitStep(step);
      changed(store.get(id));
      pump();
    },
    /** Whether the run waits for the engine to come back before it goes on (S7-09). */
    recovering: (id: string) => kept.has(id),
    resume(id: string, commit?: () => RunStep) {
      if (!api || closed || !leases.get(id)?.resumeUrl || store.activeStep(id)?.kind === 'wait') throw new Error('Inactive approval');
      emitStep(commit ? commit() : store.resume(id));
      changed(store.get(id));
      pump();
    },
    cancel: (id: string) => cancel(id),
    /** A step the core runs itself ended in an error (S7-09). */
    fail(id: string) {
      if (closed || !store.get(id).version) throw new Error('Inactive run');
      finish(id, 'failed');
    },
    async close() {
      closed = true;
      disconnect();
      await Promise.allSettled(cleaning);
      events.removeAllListeners();
    },
  };
}
export type RunQueue = ReturnType<typeof createRunQueue>;
