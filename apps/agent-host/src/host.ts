import { randomUUID } from 'node:crypto';
import {
  agentHostHello, agentLease, agentLeaseRequest, agentTask, agentTaskResult, teamProtocolVersion,
  type AgentHostHello, type AgentHostStatus, type AgentLease, type AgentTask, type AgentTaskResult,
} from '@flow/shared';

export type ThreadTask = Extract<AgentTask, { kind: 'thread.start' }>;
/** Runs one thread. Rejects when it fails; the signal interrupts it. */
export interface ThreadRunner {
  run(task: ThreadTask, signal: AbortSignal): Promise<{ threadId: string; report: string }>;
}
export interface HostLogger {
  log(level: 'info' | 'warn' | 'error', event: string, msg: string, context?: { source?: string; data?: Record<string, unknown> }): void;
}
/** HTTP-like statuses: 404 unknown lease, 409 conflict, 410 expired, 423 screen busy, 429 no free slot. */
export class HostError extends Error {
  constructor(readonly status: 404 | 409 | 410 | 423 | 429, readonly reason: string) { super(reason); }
}

interface Options {
  hostId: string;
  slots: number;
  computerUse: boolean;
  platform: AgentHostHello['platform'];
  codexVersion: string;
  mode: AgentHostHello['mode'];
  leaseMs: number;
  /** A lease with no thread for this long goes back: a core that lost the answer cannot hold it. */
  idleMs?: number;
  runner: ThreadRunner;
  logger: HostLogger;
  now?: () => number;
}
interface Held {
  lease: AgentLease;
  timer: NodeJS.Timeout;
  idle?: NodeJS.Timeout;
  threads: Map<string, AbortController>;
  /** Taken back: no new task is accepted, but the slot stays busy until its thread has stopped. */
  ending?: 'released' | 'expired' | 'closed' | 'idle';
}

const source = 'agent-host';

/**
 * Slots and the screen of one agent machine. A lease holds one slot for one run; the screen
 * goes to at most one lease at a time, and only on a machine with computer use. A lease that
 * outlives its term is taken back and its threads are interrupted.
 */
export function createAgentHost(options: Options) {
  const now = options.now ?? Date.now;
  const idleMs = options.idleMs ?? 30_000;
  const hello = agentHostHello.parse({
    protocol: teamProtocolVersion, hostId: options.hostId, platform: options.platform, codexVersion: options.codexVersion,
    slots: options.slots, computerUse: options.computerUse, mode: options.mode,
  });
  const leases = new Map<string, Held>();
  let screen: Held | null = null;
  let closing = false;
  const { logger } = options;

  function busy() { return leases.size; }
  function freeSlot() {
    const used = new Set([...leases.values()].map(held => held.lease.slot));
    for (let slot = 0; slot < options.slots; slot++) if (!used.has(slot)) return slot;
    return undefined;
  }
  function idle(held: Held) {
    clearTimeout(held.idle);
    held.idle = setTimeout(() => { if (!held.threads.size) drop(held, 'idle'); }, idleMs);
    held.idle.unref();
  }
  function drop(held: Held, reason: NonNullable<Held['ending']>) {
    if (leases.get(held.lease.leaseId) !== held || held.ending) return;
    held.ending = reason;
    clearTimeout(held.timer);
    clearTimeout(held.idle);
    for (const controller of held.threads.values()) controller.abort(reason === 'expired' ? 'expired' : 'interrupted');
    settle(held);
  }
  /** The slot and the screen come back only when no thread of the lease is left running. */
  function settle(held: Held) {
    if (!held.ending || held.threads.size || leases.get(held.lease.leaseId) !== held) return;
    leases.delete(held.lease.leaseId);
    if (screen === held) screen = null;
    logger.log(held.ending === 'released' || held.ending === 'closed' ? 'info' : 'warn', 'agent.lease.' + held.ending, 'Слот освобождён', { source,
      data: { lease: held.lease.leaseId, run: held.lease.runId, slot: held.lease.slot, busy: busy(), total: options.slots } });
  }

  function acquire(input: unknown): AgentLease {
    if (closing) throw new HostError(409, 'closing');
    const request = agentLeaseRequest.parse(input);
    if (request.screen && !options.computerUse) throw refuse('no-screen', 409, request.runId);
    if (request.screen && screen) throw refuse('screen-busy', 423, request.runId);
    const slot = freeSlot();
    if (slot === undefined) throw refuse('slots', 429, request.runId);
    const lease = agentLease.parse({
      leaseId: randomUUID(), hostId: options.hostId, runId: request.runId, executionId: request.executionId,
      slot, screen: request.screen, expiresAt: new Date(now() + options.leaseMs).toISOString(),
    });
    const held: Held = { lease, threads: new Map(), timer: setTimeout(() => drop(held, 'expired'), options.leaseMs) };
    held.timer.unref();
    idle(held);
    leases.set(lease.leaseId, held);
    if (lease.screen) screen = held;
    logger.log('info', 'agent.lease.granted', 'Слот выдан', { source,
      data: { lease: lease.leaseId, run: lease.runId, slot, screen: lease.screen, busy: busy(), total: options.slots } });
    return lease;
  }
  function refuse(reason: string, status: 409 | 423 | 429, run: string) {
    logger.log('info', 'agent.lease.refused', 'Слот не выдан', { source, data: { reason, run, busy: busy(), total: options.slots } });
    return new HostError(status, reason);
  }

  function release(leaseId: string) {
    const held = leases.get(leaseId);
    if (!held || held.ending) return false;
    drop(held, 'released');
    return true;
  }

  /** The task must carry the lease exactly as it was granted, while it is still held. */
  function holder(lease: AgentLease) {
    const held = leases.get(lease.leaseId);
    if (!held || held.ending) throw new HostError(held?.ending === 'expired' ? 410 : 404, 'lease');
    if (JSON.stringify(held.lease) !== JSON.stringify(agentLease.parse(lease))) throw new HostError(409, 'lease-mismatch');
    if (Date.parse(held.lease.expiresAt) <= now()) { drop(held, 'expired'); throw new HostError(410, 'expired'); }
    return held;
  }

  async function perform(input: unknown, signal?: AbortSignal): Promise<AgentTaskResult> {
    const task = agentTask.parse(input);
    const held = holder(task.lease);
    const result = (outcome: AgentTaskResult['outcome'], extra: Partial<AgentTaskResult> = {}) =>
      agentTaskResult.parse({ taskId: task.taskId, leaseId: task.lease.leaseId, outcome, ...extra });
    if (task.kind === 'thread.interrupt') {
      const controller = held.threads.get(task.target);
      if (!controller) return result('failed');
      controller.abort('interrupted');
      return result('interrupted');
    }
    if (task.kind !== 'thread.start') {
      // TODO(open-question-5): worktrees on the agent machine once the code host is known.
      return result('failed', { report: 'Рабочие копии на машине агентов пока не поддерживаются.' });
    }
    // One thread per slot: a second start on the same lease would exceed the slot count.
    if (held.threads.size || held.threads.has(task.taskId)) throw new HostError(409, 'slot-busy');
    const controller = new AbortController();
    const stop = () => controller.abort('interrupted');
    signal?.addEventListener('abort', stop, { once: true });
    held.threads.set(task.taskId, controller);
    clearTimeout(held.idle);
    logger.log('info', 'agent.thread.started', 'Тред запущен', { source,
      data: { lease: held.lease.leaseId, run: held.lease.runId, slot: held.lease.slot, role: task.role } });
    try {
      const answer = await options.runner.run(task, controller.signal);
      if (controller.signal.aborted) throw new Error('Interrupted');
      logger.log('info', 'agent.thread.done', 'Тред завершён', { source, data: { lease: held.lease.leaseId, run: held.lease.runId } });
      return result('done', { threadId: answer.threadId, report: answer.report });
    } catch {
      const reason = controller.signal.aborted ? controller.signal.reason : 'failed';
      const outcome = reason === 'expired' ? 'expired' : reason === 'failed' ? 'failed' : 'interrupted';
      logger.log('warn', 'agent.thread.' + outcome, 'Тред не завершён', { source, data: { lease: held.lease.leaseId, run: held.lease.runId } });
      return result(outcome);
    } finally {
      signal?.removeEventListener('abort', stop);
      held.threads.delete(task.taskId);
      if (held.ending) settle(held); else idle(held);
    }
  }

  function status(): AgentHostStatus {
    return { hostId: options.hostId, online: !closing, slots: { busy: busy(), total: options.slots },
      screen: screen?.lease.runId ?? null, seenAt: new Date(now()).toISOString() };
  }

  return {
    hello: () => hello,
    status,
    acquire,
    release,
    perform,
    close() {
      closing = true;
      for (const held of [...leases.values()]) drop(held, 'closed');
    },
  };
}
export type AgentHost = ReturnType<typeof createAgentHost>;
