import { isDeepStrictEqual } from 'node:util';
import type { Storage } from '@flow/db';
import type { Redactor } from '@flow/logging';
import {
  workflowScope, type ThreadScope,
  repositoryRegistry, repositoryTarget, knownRunner, ownRunner, workflowKey, type WorkspaceLocation, type RepositoryConfig, type RepositoryRecord, type RepositorySave, type RepositoryTarget,
  type ServiceConnection,
} from '@flow/shared';
import type { Handlers } from './gateway';

// TODO(open-question-5): the adapter is the sole authority for allowed origins,
// local roots and external links. No remote client runs during configuration.
export const examples: RepositoryTarget[] = [
  { id: 'catalog-api', remote: 'https://gitlab.invalid/store/catalog-api.git', branches: ['main', 'develop'],
    links: { sentryProject: 'catalog', jiraProject: 'CAT' } },
  { id: 'shipping-api', remote: 'https://gitlab.invalid/store/shipping-api.git', branches: ['main', 'develop'],
    links: { sentryProject: 'shipping', jiraProject: 'SHIP' } },
];
export function localLocation(item: RepositoryConfig, location: WorkspaceLocation = 'workspace') {
  return location + '/repos/' + (item.source === 'local' ? 'source-' : '') + item.id;
}
const projectRemote = (path: string, origin: string) => new URL(path.toLowerCase() + '.git', origin).href;
/** The project of the connection a saved repository belongs to, as the connection writes it. */
export function companyProject(gitlab: Extract<ServiceConnection, { kind: 'gitlab' }>, remote: string) {
  return gitlab.projects.find(path => projectRemote(path, gitlab.origin) === remote);
}
/**
 * S6-17.3d1: outside the test profile the projects of the company GitLab connection. The id is the
 * last part of the project path; a project whose id repeats an earlier one is left out.
 */
export function companyTargets(connections: ServiceConnection[]): RepositoryTarget[] {
  const of = <K extends ServiceConnection['kind']>(kind: K) =>
    connections.find((item): item is Extract<ServiceConnection, { kind: K }> => item.kind === kind);
  const gitlab = of('gitlab'), sentry = of('sentry'), jira = of('jira');
  if (!gitlab) return [];
  const seen = new Set<string>();
  return gitlab.projects.flatMap(path => {
    const id = workflowKey.safeParse(path.split('/').at(-1)!.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, ''));
    if (!id.success || seen.has(id.data)) return [];
    const target = repositoryTarget.safeParse({ id: id.data, remote: projectRemote(path, gitlab.origin),
      branches: ['main'], links: {}, company: { sentryProject: sentry?.projects ?? [], jiraProject: jira?.projects ?? [] } });
    if (!target.success) return [];
    seen.add(id.data);
    return [target.data];
  });
}
function companyTarget(item: RepositoryConfig, target: RepositoryTarget) {
  const { company } = target;
  // The computer use check needs both how to start the application and where it answers, or neither (S6-17.3d3).
  return !!company && item.source === 'clone' && ownRunner(item.setup) && knownRunner(item.test) &&
    ownRunner(item.launch ?? '') && !item.launch === !item.address && !item.links.mattermostChannel && (!item.links.sentryProject || company.sentryProject.includes(item.links.sentryProject)) &&
    (!item.links.jiraProject || company.jiraProject.includes(item.links.jiraProject));
}
export function validTarget(item: RepositoryConfig, targets: readonly RepositoryTarget[] = examples) {
  const target = targets.find(value => value.id === item.id && value.remote === item.remote);
  if (target?.company) return companyTarget(item, target);
  return !!target && target.branches.includes(item.defaultBranch) && !item.launch && !item.address &&
    ['', 'pnpm install', 'pnpm install --frozen-lockfile', 'npm ci'].includes(item.setup) &&
    ['', 'pnpm test', 'pnpm test --check', 'pnpm test --run', 'npm test'].includes(item.test) &&
    // A training profile of an older «Поток» still names a channel there; nothing reads it (S8-03).
    Object.entries(item.links).every(([key, ref]) => key === 'mattermostChannel' || target.links[key as keyof typeof item.links] === ref);
}
export function repoAvailability(item: RepositoryRecord, targets: readonly RepositoryTarget[] = examples) {
  if (!item.enabled) return 'disabled' as const;
  if (!validTarget(item, targets)) return 'unavailable' as const;
  // TODO(open-question-4): do not fall back to the external provider.
  return item.perimeter ? 'internal' as const : 'available' as const;
}
// S6-13: what a process thread may show Codex. A repository the adapter does
// not recognise counts as switched off.
/** The repositories a profile may use: the training examples, or outside the test profile the company's. */
export function repositoryTargets(db: Storage) {
  return db.runs.mode === 'replay' ? examples : companyTargets(db.companyConnections.list().map(view => view.connection));
}
export function processScope(db: Storage, workflowId: string): ThreadScope {
  const workspace = db.getSettings('data').workspace;
  const targets = repositoryTargets(db);
  return workflowScope(workflowId, db.repos.list().map(item => ({
    ...item, enabled: item.enabled && validTarget(item, targets), location: localLocation(item, workspace),
  })));
}
/**
 * S6-17.3e4: what a live chat with tools may name — the saved connections with their projects, and the
 * repositories. No addresses, no tokens and nothing about a repository whose code stays in the perimeter.
 */
export function companyFacts(db: Storage) {
  const targets = repositoryTargets(db);
  return JSON.stringify({
    connections: db.companyConnections.list().map(({ connection }) => ({ name: connection.name, kind: connection.kind,
      ...('projects' in connection && { projects: connection.projects.slice(0, 100) }),
      ...('datasources' in connection && { datasources: connection.datasources }), ...('indices' in connection && { indices: connection.indices }),
      ...('services' in connection && { services: connection.services }) })).slice(0, 20),
    repositories: db.repos.list().filter(item => repoAvailability(item, targets) === 'available').map(item => item.id).slice(0, 100),
  });
}
export function repositoryHandlers(db: Storage, owner: (generation: number) => string | undefined,
  redactor: Redactor, workflows: () => string[], changed: () => void): Handlers {
  function list({ generation }: { generation: number }) {
    if (!owner(generation)) throw new Error('Repository settings unavailable');
    const targets = repositoryTargets(db);
    const projects = db.repos.list().filter(item => validTarget(item, targets) && !redactor.containsSecret(JSON.stringify(item)));
    return repositoryRegistry.parse({
      epoch: db.access.epoch(), workspace: db.getSettings('data').workspace, workflows: workflows(), targets,
      projects: projects.map(item => ({ item, availability: repoAvailability(item, targets), location: localLocation(item, db.getSettings('data').workspace) })),
    });
  }
  function save(command: RepositorySave, create: boolean) {
    const state = list(command);
    const { item, expected, epoch } = command;
    const previous = state.projects.find(project => project.item.id === item.id);
    const revoking = previous && (!item.enabled || (item.perimeter && !previous.item.perimeter)) &&
      isDeepStrictEqual({ ...item, revision: expected }, { ...previous.item, enabled: item.enabled, perimeter: item.perimeter }) &&
      (!item.enabled || previous.item.enabled) && (item.perimeter || !previous.item.perimeter);
    if (epoch !== state.epoch || create !== (expected === null) || create === !!previous ||
        !validTarget(item, state.targets) || (!revoking && item.workflows.some(id => !state.workflows.includes(id))) ||
        redactor.containsSecret(JSON.stringify(item))) throw new Error('Invalid repository');
    db.repos.save(item, expected, epoch);
    const updated = list(command);
    changed();
    return updated;
  }
  return { 'repos.list': list, 'repos.add': input => save(input, true), 'repos.update': input => save(input, false) };
}
