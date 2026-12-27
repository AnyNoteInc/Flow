import { z } from 'zod';
import { workspaceLocation } from './access.ts';
import { agentRoles } from './preferences.ts';
import { workflowKey, referenceName } from './workflows.ts';
import { credentialLiteral, sensitiveKey } from './sensitive.ts';

const safe = (value: string) => !credentialLiteral(value) && !sensitiveKey.test(value);
export const repositoryRemote = z.string().max(256)
  // A self-hosted GitLab may listen on its own port (S6-17.3d1); SSH remotes keep the git@host:path form.
  .regex(/^(?:https:\/\/[a-z0-9][a-z0-9.-]{0,127}(?::[1-9][0-9]{0,4})?\/|git@[a-z0-9][a-z0-9.-]{0,127}:)[a-z0-9_-]+(?:\/[a-z0-9_-]+)+(?:\.git)?$/)
  .refine(value => !value.includes('..') && safe(value));
export const repositoryBranch = z.string().max(80).regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9][A-Za-z0-9_.-]*)*$/)
  .refine(value => !value.includes('..') && !value.endsWith('.') && !value.split('/').some(part => part.endsWith('.lock')) && safe(value));
/**
 * S8-12: a branch of the person's own repository or Flow's copy of one: any name Git takes (`git check-ref-format`), so
 * that `feature/#12-fix` or «правка» does not vanish. Left out: characters that do not show, what looks like a token,
 * and `$` or a backtick, which a shell prompt that prints the branch could run.
 */
export const localBranchName = z.string().min(1).max(200).refine(value =>
  !/[\p{C}\p{Z}~^:?*[\\`$]/u.test(value) && !value.includes('..') && !value.includes('@{') && value !== '@' && value !== 'HEAD' &&
  !value.startsWith('-') && !value.endsWith('.') && !credentialLiteral(value) &&
  // A part is a file name in Git's folder, with `.lock` added for a while.
  value.split('/').every(part => part !== '' && !part.startsWith('.') && !part.endsWith('.lock') && new TextEncoder().encode(part).length <= 240));
// Descriptive settings only. The renderer cannot submit a program or a path to execute.
// No shell, no path: words of letters, digits and . _ - : =, run as a program and its arguments.
const command = z.string().max(160).regex(/^(?:[A-Za-z0-9][A-Za-z0-9_.-]*(?: [A-Za-z0-9_.:=-]+)*)?$/)
  .refine(value => value.split(' ').every(word => safe(word) && !word.includes('..')));
/** S6-17.3d1: outside the test profile a command starts with a known build tool, never another program. */
export const repositoryRunners = ['pnpm', 'npm', 'yarn', 'npx', 'make', 'go', 'cargo', 'mvn', 'gradle', 'dotnet',
  'python3', 'pytest', 'tox', 'poetry', 'uv', 'bundle', 'rake', 'composer', 'mix', 'swift', 'xcodebuild'] as const;
export function knownRunner(value: string) {
  return value === '' || (repositoryRunners as readonly string[]).includes(value.split(' ')[0]!);
}
/**
 * S6-15: setup and launch run with the person's rights and without a sandbox. A command that downloads a
 * package and starts it at once would bring code that is not in the repository, so it is allowed only for
 * tests, which run in the sandbox without network.
 */
export function ownRunner(value: string) {
  const [program, ...args] = value.split(' ');
  const run = args.findIndex(item => ['run', 'run-script', 'test', 'start'].includes(item));
  const before = args.slice(0, run < 0 ? undefined : run);
  const downloads: Record<string, string[]> = { npm: ['exec', 'x', 'create', 'init', 'innit'], pnpm: ['dlx', 'create'], yarn: ['dlx', 'create'], uv: ['tool', 'x'] };
  return knownRunner(value) && program !== 'npx' && !before.some(item => downloads[program!]?.includes(item)) &&
    !(program === 'go' && args.some(item => item.includes('@')));
}
const unique = (items: string[]) => new Set(items).size === items.length;
export const repositoryLinks = z.strictObject({
  sentryProject: referenceName.optional(), jiraProject: referenceName.optional(), mattermostChannel: referenceName.optional(),
});
export const repositoryConfig = z.strictObject({
  id: workflowKey, remote: repositoryRemote, defaultBranch: repositoryBranch,
  source: z.enum(['local', 'clone']), perimeter: z.boolean().default(true), enabled: z.boolean(),
  setup: command, test: command, links: repositoryLinks,
  // S6-17.3d3: how to start the application for a computer use check, and where it answers. Loopback only.
  launch: command.optional(), address: z.union([z.literal(''), z.string().max(200)
    .regex(/^http:\/\/(?:localhost|127\.0\.0\.1):[1-9][0-9]{0,4}(?:\/[A-Za-z0-9._~/-]*)?$/)]).optional(),
  agents: z.array(z.enum(agentRoles)).max(3).refine(unique),
  workflows: z.array(workflowKey).max(50).refine(unique),
});
export const repositoryRecord = repositoryConfig.extend({ revision: z.int().positive() });
export const repositoryTarget = repositoryConfig.pick({ id: true, remote: true, links: true }).extend({
  branches: z.array(repositoryBranch).min(1).max(12),
  /** A company project (S6-17.3d1): any valid branch and a choice of linked projects from the company connections. */
  company: z.strictObject({
    sentryProject: z.array(referenceName).max(50), jiraProject: z.array(referenceName).max(50),
  }).optional(),
});
export const repositorySummary = z.strictObject({
  item: repositoryRecord, availability: z.enum(['available', 'disabled', 'internal', 'unavailable']),
  location: z.string().regex(/^workspace(?:-alt)?\/repos\/[a-z0-9-]{1,64}$/),
});
export const repositoryRegistry = z.strictObject({
  epoch: z.int().nonnegative(), workspace: workspaceLocation, projects: z.array(repositorySummary).max(100),
  targets: z.array(repositoryTarget).max(100), workflows: z.array(workflowKey).max(100),
});
export const repositorySave = z.strictObject({
  generation: z.int().nonnegative(), epoch: z.int().nonnegative(),
  expected: z.int().positive().nullable(), item: repositoryConfig,
});
export type RepositoryConfig = z.infer<typeof repositoryConfig>;
export type RepositoryRecord = z.infer<typeof repositoryRecord>;
export type RepositoryTarget = z.infer<typeof repositoryTarget>;
export type RepositoryRegistry = z.infer<typeof repositoryRegistry>;
export type RepositorySave = z.infer<typeof repositorySave>;


// Core-only identities. Neither a path nor an inode comes from the renderer.
export const repositoryCommit = z.string().regex(/^[0-9a-f]{40}$/);
export const rootDigest = z.string().regex(/^[0-9a-f]{64}$/);
export const repositoryBinding = z.strictObject({
  id: workflowKey, workspace: workspaceLocation, source: repositoryConfig.shape.source,
  identity: rootDigest, metadata: rootDigest, commit: repositoryCommit,
});
export const repositorySlot = z.strictObject({
  id: workflowKey, revision: z.int().positive(), run: z.uuid(), workspace: workspaceLocation,
  commit: repositoryCommit, identity: rootDigest,
});
export type RepositoryBinding = z.infer<typeof repositoryBinding>;
export type RepositorySlot = z.infer<typeof repositorySlot>;

export const repositoryRef = repositorySlot.pick({ id: true, revision: true, workspace: true });
export type RepositoryRef = z.infer<typeof repositoryRef>;
