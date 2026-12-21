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
  if (run.status !== 'running' || !run.version || run.workflowId !== subject.workflowId) throw new ToolRefusal('denied');
  const active = db.graphs.applied(run.workflowId);
  if (!active || active.status !== 'active' || !sameRevision(active, run.version)) throw new ToolRefusal('denied');
  const graph = db.graphs.get(run.workflowId, run.version.revision).graph;
  const step = db.runs.activeStep(run.id);
  if (step?.kind !== 'agent' || step.status !== 'running' || !graph.nodes.some(node => node.id === step.nodeId &&
      node.type === 'agent' && node.parameters.role === subject.role)) throw new ToolRefusal('denied');
  if (run.event.source === 'chat') db.chats.input(run.id, subject.account);
  // Outside the test profile a graph step has no repository of its own: `processScope` seals its
  // thread, and `runPermitted` below keeps checking the systems it reads.
  if (db.runs.mode !== 'replay') {
    if (!runPermitted(db, run)) throw new ToolRefusal('denied');
    return { graph, run, step };
  }
  if (graph.project === localProject.id) {
    if (!db.access.repo(graph.project)) throw new ToolRefusal('denied');
  } else {
    const item = db.repos.get(graph.project);
    if (!item || !checkedRoot(home, db, item) || !item.workflows.includes(subject.workflowId) ||
        !item.agents.some(role => role === subject.role)) throw new ToolRefusal('denied');
  }
  if (!runPermitted(db, run)) throw new ToolRefusal('denied');
  return { graph, run, step };
}
