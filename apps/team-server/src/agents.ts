import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  agentHostHello, agentHostStatus, agentLease, agentTaskResult, teamProtocolVersion,
  type AgentLease, type AgentTask, type AgentTaskResult,
} from '@flow/shared';
import type { TeamLogger } from './server.js';

export interface AgentHostEndpoint { id: string; origin: string; token: string }
type ThreadSpec = Omit<Extract<AgentTask, { kind: 'thread.start' }>, 'kind' | 'taskId' | 'lease'>;

class Busy extends Error {}

/**
 * The team core's side of the agent machines: a run waits for a free slot on any host, runs
 * one thread there and always gives the slot back. Hosts count their own slots, so two cores
 * or a restarted core cannot overcommit a machine.
 */
export function agentPool(hosts: AgentHostEndpoint[], logger: TeamLogger, options: { transport?: typeof fetch; retryMs?: number } = {}) {
  const transport = options.transport ?? fetch;
  const retryMs = options.retryMs ?? 500;

  async function call(host: AgentHostEndpoint, method: string, path: string, body: unknown, signal: AbortSignal) {
    return transport(host.origin + path, {
      method, redirect: 'error', credentials: 'omit', signal,
      headers: { authorization: 'Bearer ' + host.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  async function lease(host: AgentHostEndpoint, run: { runId: string; executionId: string; screen: boolean }, signal: AbortSignal) {
    const response = await call(host, 'POST', '/v1/leases', { protocol: teamProtocolVersion, ...run }, AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
    if (response.status === 429 || response.status === 423) { await response.body?.cancel(); throw new Busy(); }
    if (response.status !== 201) { await response.body?.cancel(); throw new Error('Lease refused: ' + response.status); }
    const body: unknown = await response.json();
    const granted = agentLease.safeParse(body);
    if (!granted.success || granted.data.hostId !== host.id || granted.data.runId !== run.runId ||
        granted.data.executionId !== run.executionId || granted.data.screen !== run.screen) {
      // The host did grant a slot: give it back rather than hold it for the whole lease term.
      const leaseId = agentLease.shape.leaseId.safeParse((body as { leaseId?: unknown } | null)?.leaseId);
      if (leaseId.success) await release(host, leaseId.data);
      throw new Error('Unexpected lease');
    }
    return granted.data;
  }
  async function release(host: AgentHostEndpoint, leaseId: string) {
    try {
      const response = await call(host, 'DELETE', '/v1/leases/' + leaseId, undefined, AbortSignal.timeout(10_000));
      await response.body?.cancel();
    } catch {
      // The host takes the slot back when the lease term ends.
      logger.log('warn', 'team.agent.release.failed', 'Слот не освобождён, он вернётся по сроку аренды', { source: 'team-server',
        data: { host: host.id, lease: leaseId } });
    }
  }

  return {
    /**
     * Slots of the agent machines for desktops (S5-10). A host that does not answer in time, or
     * answers for another identity, counts as offline; its slots are not counted.
     */
    async status() {
      const answers = await Promise.all(hosts.map(async host => {
        try {
          // Desktops wait for this answer: a slow machine counts as offline rather than holding them.
          const response = await call(host, 'GET', '/v1/status', undefined, AbortSignal.timeout(2_000));
          if (!response.ok) { await response.body?.cancel(); return undefined; }
          const text = await response.text();
          if (text.length > 4096) return undefined;
          const found = agentHostStatus.safeParse(JSON.parse(text));
          return found.success && found.data.hostId === host.id && found.data.online ? found.data : undefined;
        } catch { return undefined; }
      }));
      const online = answers.filter(answer => answer !== undefined);
      return { hosts: hosts.length, online: online.length,
        slots: { busy: online.reduce((sum, host) => sum + host.slots.busy, 0), total: online.reduce((sum, host) => sum + host.slots.total, 0) } };
    },
    /** Checks that every configured host answers with its own identity. */
    async hello() {
      return Promise.all(hosts.map(async host => {
        const response = await call(host, 'GET', '/v1/hello', undefined, AbortSignal.timeout(10_000));
        if (!response.ok) { await response.body?.cancel(); throw new Error('Agent host ' + host.id + ' answered ' + response.status); }
        const hello = agentHostHello.parse(await response.json());
        if (hello.hostId !== host.id) throw new Error('Agent host identity mismatch');
        return hello;
      }));
    },
    async thread(run: { runId: string; executionId: string }, spec: ThreadSpec, signal: AbortSignal): Promise<AgentTaskResult & { host: string }> {
      if (!hosts.length) throw new Error('No agent hosts');
      const reported = new Set<string>();
      for (let delay = retryMs; ; delay = Math.min(delay * 2, 5_000)) {
        signal.throwIfAborted();
        for (const host of hosts) {
          let granted: AgentLease;
          try { granted = await lease(host, { ...run, screen: false }, signal); } catch (error) {
            if (error instanceof Busy || signal.aborted || reported.has(host.id)) continue;
            // One line per host and step, not one per retry.
            reported.add(host.id);
            logger.log('warn', 'team.agent.unavailable', 'Машина агентов не выдала слот', { source: 'team-server', data: { host: host.id } });
            continue;
          }
          logger.log('info', 'team.agent.leased', 'Слот на машине агентов получен', { source: 'team-server',
            data: { host: host.id, run: run.runId, slot: granted.slot } });
          try {
            const taskId = randomUUID();
            const response = await call(host, 'POST', '/v1/tasks', { kind: 'thread.start', taskId, lease: granted, ...spec }, signal);
            if (!response.ok) { await response.body?.cancel(); throw new Error('Task answered ' + response.status); }
            const result = agentTaskResult.parse(await response.json());
            if (result.taskId !== taskId || result.leaseId !== granted.leaseId) throw new Error('Unrelated task result');
            return { ...result, host: host.id };
          } finally { await release(host, granted.leaseId); }
        }
        await sleep(delay, undefined, { signal });
      }
    },
  };
}
export type AgentPool = ReturnType<typeof agentPool>;
