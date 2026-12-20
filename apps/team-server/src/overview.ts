import type { TeamStore } from '@flow/db';
import { teamOverview, teamRun, type TeamOverview, type TeamServerConfig } from '@flow/shared';
import type { AgentPool } from './agents.js';
import type { TeamLogger } from './server.js';

const listed = 100;
const dayMs = 86_400_000;
const agentsMs = 5_000;
type Agents = Awaited<ReturnType<AgentPool['status']>>;

/**
 * What a desktop shows of the server (S5-10): the n8n workers and agent machines with their
 * slots, and the runs of the workflows this user published. Agent machines are asked at most
 * every few seconds, whoever asks.
 */
export function teamOverviews(options: { store: TeamStore; engine?: TeamServerConfig['engine']; agents?: Pick<AgentPool, 'status'>;
  logger?: TeamLogger; now?: () => number }) {
  const { store } = options;
  const now = options.now ?? Date.now;
  let agents: { at: number; value: Promise<Agents> } | undefined;
  function agentSlots() {
    if (!options.agents) return Promise.resolve(null);
    if (!agents || now() - agents.at >= agentsMs) agents = { at: now(), value: options.agents.status() };
    return agents.value;
  }

  return async (userId: string): Promise<TeamOverview> => {
    const at = now();
    const engine = options.engine && { workers: options.engine.workers,
      slots: { total: options.engine.workers * options.engine.concurrency,
        busy: Math.min(store.running(), options.engine.workers * options.engine.concurrency) } };
    // One run that does not fit the schema is left out and logged; the others are still shown.
    const runs = store.runsOf(userId, listed).flatMap(run => {
      const node = run.node ? run.graph.nodes.find(item => item.id === run.node) : undefined;
      const item = teamRun.safeParse({
        id: run.runId, workflowId: run.workflowId, name: run.graph.name, revision: run.revision, phase: run.phase,
        createdAt: new Date(run.createdAt).toISOString(), finishedAt: run.finishedAt === null ? null : new Date(run.finishedAt).toISOString(),
        step: node?.name ?? null, host: run.host, card: run.phase === 'waiting' ? run.card : null,
      });
      if (item.success) return [item.data];
      options.logger?.log('warn', 'team.run.hidden', 'Прогон не показан: запись не прошла проверку', { source: 'team-server', data: { run: run.runId } });
      return [];
    });
    return teamOverview.parse({ server: store.server, checkedAt: new Date(at).toISOString(), engine: engine ?? null,
      agents: await agentSlots(), runs, totals: store.totalsOf(userId, at - dayMs) });
  };
}
export type TeamOverviews = ReturnType<typeof teamOverviews>;
