import {
  agentRoles, extensionUsage, usageRef, workflowKey, type AgentRole, type CommChannel, type ExtensionUsage, type ServerSnapshot, type ServiceCheck,
  type UsageRef, type WorkflowDocument,
} from '@flow/shared';
import { graphReferences } from './publication';

type Graphs = { id: string; draft: WorkflowDocument | null; published: WorkflowDocument | null };
/** `ready`: a profile a role may run with (built in or approved), as role-bindings resolve() requires. */
type Declared = { kind: 'profile' | 'skill'; name: string; skills: string[]; mcp: string[]; ready: boolean };
export type UsageSources = {
  graphs: () => Graphs[];
  repositories: () => { id: string; agents: readonly AgentRole[]; workflows: readonly string[] }[];
  /**
   * Training profiles and skills, with a project those of its repository layer over the others;
   * absent in the live build, where Codex keeps what it gets now.
   */
  profiles?: (project?: string) => Declared[];
  /** Skill names loaded in Codex from `skills/` of FLOW_HOME. */
  loadedSkills: () => string[];
  servers: () => Pick<ServerSnapshot, 'origin' | 'name' | 'roles' | 'projects' | 'workflows'>[];
  /** The chat routes that get a chat server with no project or workflow restriction (live only). */
  chat: readonly ('personal' | 'mcp')[];
  /** Processes whose runs never get external servers (the daily mail in the live build). */
  serverless?: readonly string[];
  connections: () => string[];
  comms: () => { channel: CommChannel; connection: string; enabled: boolean }[];
  checks: ReadonlyMap<string, ServiceCheck>;
};

const limit = 200;
function collect() {
  const seen = new Set<string>();
  const items: UsageRef[] = [];
  return {
    add(...refs: UsageRef[]) {
      for (const ref of refs) {
        // One odd name (a graph name the result refuses) drops that reference, not the whole answer.
        if (!usageRef.safeParse(ref).success) continue;
        const key = JSON.stringify(ref.kind === 'workflow' ? [ref.kind, ref.id] : ref);
        if (seen.has(key) || items.length >= limit) continue;
        seen.add(key);
        items.push(ref);
      }
    },
    items,
  };
}

/** A workflow per graph pair: «published» when its published version names the extension, else «draft». */
function workflowUsers(graphs: Graphs[], names: (graph: WorkflowDocument) => boolean) {
  return graphs.flatMap(({ id, draft, published }): UsageRef[] => {
    const state = published && names(published) ? 'published' : draft && names(draft) ? 'draft' : undefined;
    // A graph name may hold a tab, which the result's names refuse: shown as a space.
    const name = (draft ?? published)?.name.replace(/\p{Cc}/gu, ' ').trim();
    return state && name ? [{ kind: 'workflow', id, name, state }] : [];
  });
}

export function extensionUsageOf(sources: UsageSources): ExtensionUsage {
  const graphs = sources.graphs();
  const references = new Map<WorkflowDocument, ReturnType<typeof graphReferences>>();
  const refs = (graph: WorkflowDocument) => {
    let found = references.get(graph);
    if (!found) references.set(graph, found = graphReferences(graph));
    return found;
  };
  const repositories = sources.repositories();
  const declared = sources.profiles?.() ?? [];
  const profiles = declared.filter(item => item.kind === 'profile');
  // The profiles a step of a project runs with: read once per project.
  const byProject = new Map<string, Declared[]>();
  const profileIn = (project?: string) => {
    if (!project) return profiles;
    let found = byProject.get(project);
    if (!found) byProject.set(project, found = (sources.profiles?.(project) ?? []).filter(item => item.kind === 'profile'));
    return found;
  };

  const roleUsers = (role: AgentRole) => {
    const users = collect();
    users.add(...workflowUsers(graphs, graph => refs(graph).roles.includes(role)));
    users.add(...repositories.filter(repo => repo.agents.includes(role)).map(repo => ({ kind: 'repository' as const, id: repo.id })));
    // A role binds the profile of the same name (role-bindings.ts).
    users.add(...profiles.filter(item => item.name === role).map(item => ({ kind: 'profile' as const, name: item.name })));
    return users.items;
  };
  const roles = agentRoles.map(role => ({ role, users: roleUsers(role) }));

  const skillNames = [...new Set([...sources.loadedSkills(), ...declared.filter(item => item.kind === 'skill').map(item => item.name)])].sort();
  const skills = skillNames.map(name => {
    const users = collect();
    for (const profile of profiles.filter(item => item.skills.includes(name))) {
      users.add({ kind: 'profile', name: profile.name });
      const role = agentRoles.find(item => item === profile.name);
      if (role) users.add(...roleUsers(role));
    }
    return { name, users: users.items };
  });

  // Servers of the same name from several layers: the union of what they declare.
  const byName = new Map<string, ReturnType<UsageSources['servers']>>();
  for (const server of sources.servers()) byName.set(server.name, [...byName.get(server.name) ?? [], server]);
  const servers = [...byName].map(([name, layers]) => {
    const users = collect();
    // As tool-access selected(): a repository's layer replaces the others of the same name in its project.
    const overridden = new Set(layers.flatMap(layer => layer.origin.kind === 'repo' ? [layer.origin.key] : []));
    // In the training build a step gets a server only through the profile of its role (role-bindings permits()).
    const granted = (role: AgentRole, project?: string) => !sources.profiles ||
      profileIn(project).some(item => item.name === role && item.ready && item.mcp.includes(name));
    for (const { origin, roles, projects, workflows } of layers) {
      users.add(...workflowUsers(graphs, graph => !sources.serverless?.includes(graph.id) &&
        (origin.kind === 'repo' ? graph.project === origin.key : !graph.project || !overridden.has(graph.project)) &&
        (!workflows.length || workflows.includes(graph.id)) &&
        (!projects.length || projects.includes(graph.project)) &&
        refs(graph).roles.some(role => roles.includes(role) && granted(role, graph.project))));
      users.add(...projects.map(id => ({ kind: 'repository' as const, id })));
      if (roles.includes('chat') && !projects.length && !workflows.length)
        users.add(...sources.chat.map(route => ({ kind: 'chat' as const, route })));
    }
    users.add(...profiles.filter(item => item.mcp.includes(name)).map(item => ({ kind: 'profile' as const, name: item.name })));
    return { name, users: users.items };
  });

  const comms = sources.comms().filter(account => account.enabled);
  const connectionNames = [...new Set([...sources.connections(), ...graphs.flatMap(({ draft, published }) =>
    [draft, published].flatMap(graph => graph ? refs(graph).connections : []))])];
  const connections = connectionNames.map(name => {
    const users = collect();
    users.add(...workflowUsers(graphs, graph => refs(graph).connections.includes(name)));
    users.add(...comms.filter(account => account.connection === name).map(account => ({ kind: 'comms' as const, channel: account.channel })));
    const lastCheck = sources.checks.get(name);
    return { name, users: users.items, ...lastCheck && { lastCheck } };
  });

  return extensionUsage.parse({ roles, skills: skills.slice(0, 64), servers: servers.slice(0, 64), connections: connections.slice(0, 64) });
}

/** The skill names among the loaded configuration paths: `skills/<name>/SKILL.md`. */
export function loadedSkillNames(paths: readonly string[]) {
  // A name the result schema refuses (such as `aux`) is left out, so one file does not break the whole answer.
  return paths.flatMap(path => /^skills\/([a-z][a-z0-9-]{0,39})\/SKILL\.md$/.exec(path)?.[1] ?? [])
    .filter(name => workflowKey.safeParse(name).success);
}

/**
 * The last result of «Проверить подключение», in the core's memory only (S7-12): nothing goes to flow.db.
 * A change of the connections forgets it, and a check that overlapped a change is not kept.
 */
export function connectionChecks(revision: (name: string) => number | undefined) {
  const results = new Map<string, ServiceCheck>();
  let epoch = 0;
  return {
    results: results as ReadonlyMap<string, ServiceCheck>,
    async check(name: string, run: () => ServiceCheck | Promise<ServiceCheck>) {
      const started = epoch, before = revision(name);
      const result = await run();
      if (started === epoch && before !== undefined && revision(name) === before) results.set(name, result);
      return result;
    },
    forget(...names: (string | undefined)[]) {
      epoch++;
      for (const name of names) if (name) results.delete(name);
    },
  };
}
