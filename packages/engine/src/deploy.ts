import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { versionedWorkflow, type VersionedWorkflow } from '@flow/shared';
import type { N8nApi } from './api.js';
import { graphNodes, linearConnections } from './lab.js';
import { webhookNodes, type InstalledWorkflow } from './workflow.js';

type Api = Pick<N8nApi, 'request'>;
const copy = z.object({ id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/), active: z.boolean() });

export async function importVersion(api: Api, input: VersionedWorkflow): Promise<InstalledWorkflow> {
  const { graph, revision, digest } = versionedWorkflow.parse(input);
  const path = 'flow-graph-' + randomUUID();
  const nodes = [...webhookNodes(path), ...graphNodes(graph)];
  const result = copy.parse(await api.request('POST', 'workflows', {
    name: 'flow-graph.' + graph.id + '.' + revision + '.' + digest.slice(0, 16), nodes,
    connections: linearConnections(nodes), settings: { executionOrder: 'v1' },
  }));
  if (result.active) throw new Error('Unexpected active import');
  return { id: result.id, path, name: graph.id, version: { revision, digest } };
}

export async function versionActive(api: Api, id: string) {
  const row = copy.parse(await api.request('GET', 'workflows/' + copy.shape.id.parse(id)));
  if (row.id !== id) throw new Error('Unexpected engine workflow');
  return row.active;
}

export async function setVersionActive(api: Api, id: string, active: boolean) {
  const resource = 'workflows/' + copy.shape.id.parse(id);
  const reply = copy.parse(await api.request('POST', resource + (active ? '/activate' : '/deactivate'), {}));
  if (reply.id !== id || reply.active !== active) throw new Error('No activation confirmation');
  const state = copy.parse(await api.request('GET', resource));
  if (state.id !== id || state.active !== active) throw new Error('Engine state mismatch');
}

// The replay profile belongs to this instance. Never take over an old webhook after
// a sidecar restart, including an activation whose HTTP reply was lost.
export async function clearVersionRoutes(api: Api, workflow?: string) {
  const page = z.object({ data: z.array(copy.extend({ name: z.string() })), nextCursor: z.string().nullish() });
  let cursor: string | null | undefined;
  const active = new Set<string>();
  const seen = new Set<string>();
  do {
    const response = await api.request('GET', 'workflows?active=true&limit=200' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
    const result = page.parse(response);
    for (const row of result.data) {
      const id = /^flow-graph\.([a-z][a-z0-9-]{0,39})\.\d+\.[a-f0-9]{16}$/.exec(row.name)?.[1];
      if (id && row.active && (!workflow || id === workflow)) active.add(row.id);
    }
    cursor = result.nextCursor;
    if (cursor) {
      if (seen.has(cursor) || seen.size >= 1000) throw new Error('Unbounded workflow list');
      seen.add(cursor);
    }
  } while (cursor);
  for (const id of active) await setVersionActive(api, id, false);
}

/**
 * Deployment primitives shared by the local sidecar and the team server's n8n in queue
 * mode. Both speak the same public API; only the transport differs (loopback with a
 * proof header locally, the server's internal network remotely).
 */
export interface WorkflowEngine {
  install(input: VersionedWorkflow): Promise<InstalledWorkflow>;
  active(id: string): Promise<boolean>;
  activate(id: string, active: boolean): Promise<void>;
  /** Deactivates every Flow copy, or only those of one workflow. */
  clear(workflow?: string): Promise<void>;
}
export function n8nEngine(api: Api): WorkflowEngine {
  return {
    install: input => importVersion(api, input),
    active: id => versionActive(api, id),
    activate: (id, active) => setVersionActive(api, id, active),
    clear: workflow => clearVersionRoutes(api, workflow),
  };
}
