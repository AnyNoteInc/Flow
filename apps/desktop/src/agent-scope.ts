import { ToolRefusal } from '@flow/mcp';
import { sameRevision, type ToolSubject } from '@flow/shared';
import type { Storage } from '@flow/db';
import { checkedRoot } from './project-workspaces';
import { localProject, runPermitted } from './access';

// No caller-supplied project, role override or version. Only the core's
// current run and executing graph step can grant access.
export function authorizedStep(home: string, db: Storage, subject: ToolSubject) {
  if (!subject.runId || !subject.workflowId || !subject.account) throw new ToolRefusal('denied');
  const run = db.runs.get(subject.runId);
  // S8-06: an agent step whose call waited for the person goes on while its execution is parked.
  if (!['running', 'waiting'].includes(run.status) || !run.version || run.workflowId !== subject.workflowId) throw new ToolRefusal('denied');
  const active = db.graphs.applied(run.workflowId);
  if (!active || active.status !== 'active' || !sameRevision(active, run.version)) throw new ToolRefusal('denied');
  const graph = db.graphs.get(run.workflowId, run.version.revision).graph;
  const step = db.runs.activeStep(run.id);
  const node = graph.nodes.find(item => item.id === step?.nodeId);
  if (step?.kind !== 'agent' || step.status !== run.status || node?.type !== 'agent' || node.parameters.role !== subject.role) throw new ToolRefusal('denied');
  if (run.event.source === 'chat') db.chats.input(run.id, subject.account);
  // Outside the test profile a graph step has no repository of its own: `processScope` seals its
  // thread, and `runPermitted` below keeps checking the systems it reads.
  if (db.runs.mode !== 'replay') {
    if (!runPermitted(db, run)) throw new ToolRefusal('denied');
    return { graph, run, step, node };
  }
  if (graph.project === localProject.id) {
    if (!db.access.repo(graph.project)) throw new ToolRefusal('denied');
  } else {
    const item = db.repos.get(graph.project);
    if (!item || !checkedRoot(home, db, item) || !item.workflows.includes(subject.workflowId) ||
        !item.agents.some(role => role === subject.role)) throw new ToolRefusal('denied');
  }
  if (!runPermitted(db, run)) throw new ToolRefusal('denied');
  return { graph, run, step, node };
}

/**
 * S7-09: the agent of a run's browser step. The run is that of the subject and still on its browser step, of the
 * version the process runs now; the step's tools act only in the run's tab. Returns the run as its tab shows it.
 */
export function authorizedBrowserStep(db: Storage, subject: ToolSubject) {
  if (subject.area !== 'browser' || subject.role !== 'analyst' || !subject.runId || !subject.workflowId || !subject.account) return undefined;
  try {
    const run = db.runs.get(subject.runId);
    if (!['running', 'waiting'].includes(run.status) || !run.version || run.workflowId !== subject.workflowId) return undefined;
    const active = db.graphs.applied(run.workflowId);
    if (!active || active.status !== 'active' || !sameRevision(active, run.version)) return undefined;
    const graph = db.graphs.get(run.workflowId, run.version.revision).graph;
    const step = db.runs.activeStep(run.id);
    if (step?.kind !== 'browser' || !graph.nodes.some(node => node.id === step.nodeId && node.type === 'browser')) return undefined;
    if (!runPermitted(db, run)) return undefined;
    return { id: run.id, name: graph.name.slice(0, 100) };
  } catch { return undefined; }
}
