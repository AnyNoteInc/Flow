import { isDeepStrictEqual } from 'node:util';
import type { Storage } from '@flow/db';
import type { Redactor } from '@flow/logging';
import {
  workflowScope, type ThreadScope,
  repositoryRegistry, type WorkspaceLocation, type RepositoryConfig, type RepositoryRecord, type RepositorySave, type RepositoryTarget,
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
export function validTarget(item: RepositoryConfig, targets: readonly RepositoryTarget[]) {
  const target = targets.find(value => value.id === item.id && value.remote === item.remote);
  return !!target && target.branches.includes(item.defaultBranch) && !item.launch && !item.address &&
    ['', 'pnpm install', 'pnpm install --frozen-lockfile', 'npm ci'].includes(item.setup) &&
    ['', 'pnpm test', 'pnpm test --check', 'pnpm test --run', 'npm test'].includes(item.test) &&
    // A training profile of an older «Поток» still names a channel there; nothing reads it (S8-03).
    Object.entries(item.links).every(([key, ref]) => key === 'mattermostChannel' || target.links[key as keyof typeof item.links] === ref);
}
export function repoAvailability(item: RepositoryRecord, targets: readonly RepositoryTarget[]) {
  if (!item.enabled) return 'disabled' as const;
  if (!validTarget(item, targets)) return 'unavailable' as const;
  // TODO(open-question-4): do not fall back to the external provider.
  return item.perimeter ? 'internal' as const : 'available' as const;
}
/** The repositories a profile may use: the training examples. The released app has none, and its old rows act no more (S8-04). */
export function repositoryTargets(db: Storage) {
  return db.runs.mode === 'replay' ? examples : [];
}
// S6-13: what a process thread may show Codex. A repository the adapter does
// not recognise counts as switched off.
export function processScope(db: Storage, workflowId: string): ThreadScope {
  const workspace = db.getSettings('data').workspace;
  const targets = repositoryTargets(db);
  if (!targets.length) return workflowScope(workflowId, []);
  return workflowScope(workflowId, db.repos.list().map(item => ({
    ...item, enabled: item.enabled && validTarget(item, targets), location: localLocation(item, workspace),
  })));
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
