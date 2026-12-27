import { recordedIssueMatches } from '@flow/integrations';
import { defaultPolicy, effectivePolicy, type ToolCatalog } from '@flow/mcp';
import type { Storage } from '@flow/db';
import {
  internalTool, sourceKind, standardLimits, toolPolicy, toolRole,
  type RunSummary, type AccessEdit, type AccessSettings, type InternalTool, type SourceKind, type ToolAccess, type ToolRole,
} from '@flow/shared';

export const localProject = { id: 'billing-api', branch: 'main', remote: 'https://gitlab.invalid/billing/billing-api' };

export function toolRules(db: Storage, tools: ToolCatalog, role: ToolRole, name: InternalTool): ToolAccess {
  const operation = tools[name];
  const selection = db.permissions.policy(role, name) ?? defaultPolicy(name);
  const subject = {
    role, runId: role === 'chat' || role === 'assistant' ? undefined : 'scope',
    // One chat has every tool (S8-07), its notes and lists to confirm too.
    // The analyst has the browser in a browser step (S7-09), the reviewer in the check of an interface (S7-13).
    area: role === 'chat' ? 'personal' as const : ['analyst', 'reviewer'].includes(role) && name.startsWith('browser_') ? 'browser' as const : undefined,
  };
  const resolve = (policy: typeof selection) => {
    const actual = effectivePolicy(subject, name, policy);
    return !operation || (actual === 'ask' && !operation.ask) ? 'deny' as const : actual;
  };
  const choices = toolPolicy.options.filter(choice => resolve(choice) === choice);
  const effective = resolve(selection);
  return { role, name, effective, choices, selected: choices.includes(selection) ? selection : effective,
    description: operation?.description.description ?? 'Инструмент недоступен' };
}

export function sourceIntervals(db: Storage, source: SourceKind) {
  const limit = (db.getSettings('watches').watchLimits ?? standardLimits).minutes;
  return Math.max(limit, db.access.source(source).minutes);
}

export function controls(db: Storage, tools: ToolCatalog, online: (source: SourceKind) => boolean,
  changed: (edit: AccessEdit) => void) {
  function read(): AccessSettings {
    return {
      epoch: db.access.epoch(), application: db.access.application(), repo: db.access.repo(localProject.id),
      tools: toolRole.options.flatMap(role => internalTool.options.map(name => toolRules(db, tools, role, name))),
      connections: sourceKind.options.map(source => ({
        ...db.access.source(source), permitted: db.access.domain(source), online: online(source) && db.access.enabled(source),
        effectiveMinutes: sourceIntervals(db, source),
      })),
    };
  }
  function edit(input: AccessEdit) {
    if (input.kind === 'tool' && !toolRules(db, tools, input.role, input.name).choices.includes(input.policy))
      throw new Error('Out of scope');
    db.access.change(input, localProject);
    changed(input);
    return read();
  }
  return { read, edit };
}

// Recheck after a pause as well as on revocation. A completed wait step
// can still be queued behind another execution and hold a one-use endpoint.
export function runPermitted(db: Storage, run: RunSummary) {
  if (db.runs.mode === 'replay' && !recordedIssueMatches(run.event, run.workflowId)) return false;
  if (run.version) {
    const graph = db.graphs.get(run.workflowId, run.version.revision).graph;
    return graph.nodes.every(node => node.type !== 'collect' && node.type !== 'wait' || db.access.enabled(node.parameters.source));
  }
  if (run.workflowId !== 'sentry-fix') return true;
  // Outside the test profile the repository of the run is checked by companyFix.
  if (db.runs.mode === 'replay' && !db.access.repo(localProject.id) || !db.access.enabled('sentry')) return false;
  const step = db.runs.detail(run.id).steps.at(-1);
  if (!db.access.application() && (step?.kind === 'verify' || step?.kind === 'permission' && step.status !== 'completed')) return false;
  if (!db.access.application() && step?.kind === 'permission' &&
      db.inbox.list({ runId: run.id }).find(item => item.content.kind === 'computer')?.status === 'approved') return false;
  if (!db.access.enabled('gitlab') && (step?.kind === 'publish' ||
    ((step?.kind === 'approval' && step.status === 'completed' || step?.kind === 'decision') &&
      db.inbox.list({ runId: run.id }).find(item => item.content.kind === 'change')?.status === 'approved'))) return false;
  return true;
}
