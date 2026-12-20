import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { graphDigest } from '@flow/config';
import type { TeamDevice, TeamStore } from '@flow/db';
import { EngineResponseError, type WorkflowEngine } from '@flow/engine';
import { sameRevision, teamProtocolVersion, teamPublication, type TeamPublicationResult } from '@flow/shared';

export class PublicationError extends Error {
  constructor(readonly status: 400 | 401 | 403 | 409 | 429 | 502, message: string, readonly detail?: string) { super(message); }
}

/** Writes the approved copy into the server's workflows/ folder: private, atomic, never through a link. */
async function writeCopy(folder: string, id: string, content: string) {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const target = join(folder, id + '.json');
  // A fresh name each time: a crash between open and rename cannot block later writes.
  const temporary = join(folder, '.' + id + '.' + randomUUID() + '.tmp');
  const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally { await handle.close(); }
  try { await rename(temporary, target); }
  catch (error) { await rm(temporary, { force: true }); throw error; }
}

/**
 * Applies approved publications one workflow at a time. The desktop sends the copy only
 * after the inbox decision; the server checks the digest, refuses a stale or reordered
 * publication and makes a repeated one a no-op.
 */
export function publications(options: { store: TeamStore; engine: WorkflowEngine; home: string }) {
  const { store, engine } = options;
  const chains = new Map<string, Promise<unknown>>();
  const waiting = new Map<string, number>();
  const queueLimit = 2;

  function result(id: string): TeamPublicationResult {
    const row = store.publication(id)!;
    return { protocol: teamProtocolVersion, workflowId: id, version: { revision: row.version.revision, digest: row.version.digest },
      status: row.action === 'publish' ? 'active' : 'inactive' };
  }

  async function apply(device: TeamDevice, input: unknown): Promise<TeamPublicationResult> {
    const parsed = teamPublication.safeParse(input);
    if (!parsed.success) throw new PublicationError(400, 'Invalid publication');
    const { card, action, version, previous } = parsed.data;
    if (graphDigest(version.graph) !== version.digest) throw new PublicationError(400, 'Digest mismatch');
    // A publication that waited behind another one must not outlive a revoked device (S5-14).
    if (!store.deviceActive(device.id)) throw new PublicationError(401, 'Device revoked');
    const id = version.graph.id;
    const existing = store.publication(id);
    // Only the user who first published a team workflow may change it. Sharing comes with S5-08.
    if (existing && existing.owner !== device.user.id) throw new PublicationError(403, 'Not the owner');
    if (existing?.stage === 'applied' && existing.card.id === card.id) {
      // The same approved card again, for example after a lost reply: report, do not redeploy.
      if (existing.card.digest !== card.digest || !sameRevision(existing.version, version) || existing.action !== action)
        throw new PublicationError(409, 'Card reused');
      return result(id);
    }
    const current = store.current(id);
    if (!sameRevision(current, previous) || (current && version.revision < current.revision))
      throw new PublicationError(409, 'Stale publication');

    const base = { version, card, action, deviceId: device.id, owner: existing?.owner ?? device.user.id };
    store.savePublication({ ...base, stage: 'applying', engineId: null });
    try {
      await writeCopy(join(options.home, 'workflows'), id, JSON.stringify(version.graph, null, 2) + '\n');
      // Drop every older copy first; a running execution keeps its own snapshot.
      await engine.clear(id);
      let engineId: string | null = null;
      if (action === 'publish') {
        const installed = await engine.install(version);
        engineId = installed.id;
        await engine.activate(installed.id, true);
      }
      store.savePublication({ ...base, stage: 'applied', engineId });
    } catch (error) {
      store.savePublication({ ...base, stage: 'failed', engineId: null });
      // Only the class or HTTP status: an n8n body could echo request data.
      const cause = error instanceof EngineResponseError ? 'n8n HTTP ' + error.status : error instanceof Error ? error.name : 'unknown';
      throw new PublicationError(502, 'Engine unavailable', cause);
    }
    return result(id);
  }

  return {
    /** Publications of one workflow never overlap; different workflows proceed independently. */
    publish(device: TeamDevice, input: unknown) {
      const id = teamPublication.safeParse(input).data?.version.graph.id ?? '';
      // A slow n8n must not let one device pile up publications for a workflow.
      const queued = waiting.get(id) ?? 0;
      if (queued >= queueLimit) return Promise.reject(new PublicationError(429, 'Publication queue is full'));
      waiting.set(id, queued + 1);
      const previous = chains.get(id) ?? Promise.resolve();
      const task = previous.catch(() => {}).then(() => apply(device, input))
        .finally(() => { const left = (waiting.get(id) ?? 1) - 1; if (left) waiting.set(id, left); else waiting.delete(id); });
      const tail = task.catch(() => {});
      chains.set(id, tail);
      void tail.then(() => { if (chains.get(id) === tail) chains.delete(id); });
      return task;
    },
    /** A user sees only their own team workflows. */
    status(device: TeamDevice, id: string) {
      const row = store.publication(id);
      return row && row.owner === device.user.id ? { ...result(id), stage: row.stage, applied: row.applied } : undefined;
    },
    async idle() { await Promise.all(chains.values()); },
  };
}
export type Publications = ReturnType<typeof publications>;
