import { join } from 'node:path';
import { checkedFolder, checkedText, pinnedDirectory, recoverThreadSkills, sourceDigest, stageThreadSkills, threadSkills } from '@flow/config';
import type { Storage } from '@flow/db';
import type { Redactor } from '@flow/logging';
import {
  boundProfile, defaultPresets, documentText, internalTool, rolePreset, type AgentRole, type BoundProfile,
  type Presets, type ServerCard, type ToolSubject, type WorkflowDocument, type RolePreset,
} from '@flow/shared';
import type { ProfileService } from './profiles';
import type { ServerTrust } from './server-trust';
import type { GraphAgent } from './summary';
import { localProject } from './access';

interface Active {
  user: string; role: AgentRole; project: string; profile: BoundProfile; workflow?: string; run?: string; revoked: boolean;
}
export function roleBindings(home: string, db: Storage, profiles: ProfileService, servers: ServerTrust, redactor: Redactor) {
  const root = pinnedDirectory(home);
  const state = pinnedDirectory(checkedFolder(join(root(), 'state')));
  const profileRoot = pinnedDirectory(checkedFolder(join(state(), 'codex')));
  const codex = () => { root(); state(); return profileRoot(); };
  const active = new Map<string, Active>();
  try {
    if (!recoverThreadSkills(codex())) profiles.damaged();
  } catch { profiles.damaged(); }

  function resolve(role: AgentRole, project: string, workflow?: string) {
    const user = profiles.user();
    const local = project === localProject.id;
    if (local && !db.access.repo(project)) throw new Error('Project disabled');
    if (!local) {
      const item = db.repos.get(project);
      if (!item?.agents.includes(role) || (workflow && !item.workflows.includes(workflow))) throw new Error('Role outside project');
    }
    const { entries } = profiles.catalog(user, local ? undefined : project);
    const entry = entries.find(item => item.row.kind === 'profile' && item.row.name === role);
    if (!entry?.details || entry.details.kind !== 'profile' || !['builtin', 'approved'].includes(entry.row.status))
      throw new Error('Unconfirmed profile');
    const details = entry.details;
    const skills = details.skills.map(name => {
      const skill = entries.find(item => item.row.kind === 'skill' && item.row.name === name);
      if (skill?.details?.kind !== 'skill' || !['plain', 'approved'].includes(skill.row.status))
        throw new Error('Unconfirmed dependency');
      return { name, files: skill.item.files, description: skill.details.description,
        revision: skill.row.digest, version: skill.row.revision };
    });
    const pool = details.mcp.length ? servers.scan(user).items : [];
    const peers = details.mcp.map(name => {
      const named = pool.filter(item => item.server.name === name);
      const server = named.find(item => item.server.origin.kind === 'repo' && item.server.origin.key === project) ??
        named.find(item => item.server.origin.kind !== 'repo');
      if (!server || server.status !== 'approved' || !server.server.roles.includes(role) ||
          server.server.projects.length && !server.server.projects.includes(project) ||
          server.server.workflows.length && (!workflow || !server.server.workflows.includes(workflow))) throw new Error('Unavailable MCP server');
      return server;
    });
    const common = documentText.parse(checkedText(root(), 'AGENTS.md').text);
    if (redactor.containsSecret(common)) throw new Error('Invalid instructions');
    const revision = sourceDigest(JSON.stringify({
      user, role, project, common, row: entry.row,
      skills: skills.map(({ name, version, revision }) => [name, version, revision]),
      peers: peers.map(item => [item.path, item.digest, item.revision]),
      policy: internalTool.options.map(name => [name, db.permissions.policy(role, name)]),
      application: details.computerUse && db.access.application(), externalEpoch: peers.length ? db.access.epoch() : undefined,
    }));
    return { details, user, revision, skills, common };
  }
  function configuration(graph: WorkflowDocument, input?: Presets) {
    const presets = structuredClone(input ?? defaultPresets);
    const revisions: string[] = [];
    for (const role of new Set(graph.nodes.flatMap(node => node.type === 'agent' ? [node.parameters.role] : []))) {
      const snapshot = resolve(role, graph.project, graph.id);
      revisions.push(snapshot.revision);
      if (snapshot.details.model) presets[role].model = snapshot.details.model;
    }
    return { presets, revision: sourceDigest(JSON.stringify(revisions)) };
  }
  function live(subject: ToolSubject) {
    if (!subject.profileSlot) return true;
    const held = active.get(subject.profileSlot);
    if (!held || held.revoked || subject.account !== held.user || held.role !== subject.role ||
        held.run !== subject.runId || held.workflow !== subject.workflowId) return false;
    try {
      const snapshot = resolve(held.role, held.project, held.workflow);
      if (snapshot.revision === held.profile.revision) {
        threadSkills(codex(), held.profile);
        return true;
      }
    } catch { /* Revoke permanently on an unavailable profile or a changed directory. */ }
    held.revoked = true;
    return false;
  }
  function permits(subject: ToolSubject, server: ServerCard) {
    if (!subject.profileSlot) return subject.role === 'chat';
    return live(subject) && active.get(subject.profileSlot)!.profile.servers.includes(server.server.name);
  }

  async function withRole<T>(role: AgentRole, project: string, slot: string, prompt: string,
    options: { model?: string; effort?: RolePreset['effort']; workflow?: string; run?: string },
    work: (profile: BoundProfile) => Promise<T>) {
    const { details, user, revision, common, skills } = resolve(role, project, options.workflow);
    const preset = (db.getSettings('codex').presets ?? defaultPresets)[role];
    const model = rolePreset.shape.model.parse(options.model ?? details.model ?? preset.model);
    if (active.has(slot)) throw new Error('Occupied thread slot');
    const tree = stageThreadSkills(codex(), slot, skills.map(skill => skill.files));
    try {
      // Only trusted step and role instructions select skills. Mail, memory,
      // tool payloads and user messages can never turn into file selectors.
      const requests = new Set(Array.from((details.instructions + '\n' + prompt).matchAll(/(?:^|\s)\$([a-z][a-z0-9-]{0,39})(?![\w-])/g),
        match => match[1]));
      const profile = boundProfile.parse({
        slot, seal: tree.seal, revision, name: role, model, effort: options.effort ?? preset.effort,
        sandbox: role === 'developer' ? details.sandbox : 'read-only', computerUse: details.computerUse && db.access.application(),
        instructions: details.instructions, common, servers: details.mcp,
        skills: skills.map(({ name, description, revision }) => ({ name, description, revision, requested: requests.has(name) })),
      });
      if (redactor.containsSecret(JSON.stringify(profile))) throw new Error('Unsafe profile');
      active.set(slot, { role, project, user, profile: structuredClone(profile), workflow: options.workflow, run: options.run, revoked: false });
      const result = await work(profile);
      if (user !== profiles.user()) throw new Error('Session changed');
      threadSkills(codex(), profile);
      return result;
    } finally {
      active.delete(slot);
      try { tree.close(); } catch { profiles.damaged(); }
    }
  }
  function forGraph(agent: GraphAgent, graph: WorkflowDocument, expected?: string): GraphAgent {
    return (task, signal, job) => {
      if (expected && configuration(graph).revision !== expected) throw new Error('Changed profile');
      return withRole(task.role, graph.project, task.threadId, task.prompt,
        { model: task.model, effort: task.effort, workflow: graph.id, run: job?.runId },
        binding => agent({ ...task, binding }, signal, job));
    };
  }
  function lock(role: AgentRole, project: string, workflow: string) {
    const current = resolve(role, project, workflow);
    if (role === 'developer' && current.details.sandbox !== 'workspace-write') throw new Error('Read-only role');
    return () => {
      const next = resolve(role, project, workflow);
      if (current.user !== next.user || current.revision !== next.revision) throw new Error('Role revoked');
    };
  }
  return { configuration, permits, live, withRole, forGraph, resolve, lock };
}
export type RoleBindings = ReturnType<typeof roleBindings>;
