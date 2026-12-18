import { z } from 'zod';
import { sourceKind, workflowKey, editableWorkflowId } from './workflows.ts';
import { scheduleTrigger } from './schedules.ts';
import { pollMinutes } from './access.ts';
import { externalToolName, internalTool, toolRole, toolPolicy } from './tools.ts';
import { repositoryConfig, repositoryLinks, type RepositoryConfig } from './repositories.ts';
import { sourceOrigin } from './trust.ts';
import { routeRule } from './routing.ts';

export const transferName = z.literal('flow.export.toml');
const repo = repositoryConfig.shape;
export const portableProject = z.strictObject({
  remote: repo.remote, default_branch: repo.defaultBranch, source: repo.source,
  enabled: repo.enabled, perimeter: z.boolean(), setup: repo.setup, test: repo.test,
  agents: repo.agents, workflows: repo.workflows,
  links: z.strictObject({
    sentry_project: repositoryLinks.shape.sentryProject, jira_project: repositoryLinks.shape.jiraProject,
    mattermost_channel: repositoryLinks.shape.mattermostChannel,
  }),
});
export type PortableProject = z.infer<typeof portableProject>;
export function projectForTransfer(item: RepositoryConfig): PortableProject {
  const { remote, defaultBranch, enabled, perimeter, source, setup, test, links, agents, workflows } = item;
  return portableProject.parse({ remote, default_branch: defaultBranch, enabled, perimeter, source, setup, test,
    links: {
      ...(links.sentryProject && { sentry_project: links.sentryProject }),
      ...(links.jiraProject && { jira_project: links.jiraProject }),
      ...(links.mattermostChannel && { mattermost_channel: links.mattermostChannel }),
    }, agents: [...agents].sort(), workflows: [...workflows].sort() });
}
export function projectFromTransfer(id: string, raw: PortableProject) {
  const { links, default_branch: defaultBranch, ...fields } = portableProject.parse(raw);
  return repositoryConfig.parse({ id, ...fields, defaultBranch, links: {
    ...(links.sentry_project && { sentryProject: links.sentry_project }),
    ...(links.jira_project && { jiraProject: links.jira_project }),
    ...(links.mattermost_channel && { mattermostChannel: links.mattermost_channel }),
  } });
}
const connection = z.strictObject({
  minutes: pollMinutes, enabled: z.boolean(), permitted: z.boolean(),
  reference: z.enum(['${secret:sentry}', '${secret:jira}', '${secret:gitlab}']).optional(),
});
const rule = routeRule.shape;
const portableRule = z.strictObject({
  id: rule.id, source: rule.source, eventType: rule.eventType, project: rule.project, state: rule.state,
  minimum: rule.minimum, priority: rule.priority, windowMinutes: rule.windowMinutes,
  workflowId: rule.workflowId, enabled: rule.enabled, inbox: rule.inbox,
  // User-entered match strings may contain private text. Do not export
  // them or silently widen the rule on a different installation.
  requires_filter: z.boolean(),
}).refine(({ requires_filter, ...fields }) => (!requires_filter || !fields.enabled) &&
  routeRule.safeParse({ ...fields, revision: 0 }).success);
const override = z.strictObject({ role: toolRole, name: internalTool, policy: toolPolicy });
const external = z.strictObject({
  origin: sourceOrigin, role: toolRole, name: externalToolName,
  policy: z.enum(['ask', 'deny']).optional(), domain: z.enum(['ask', 'deny']).optional(),
  endpoint: z.string().max(180).regex(/^(?:stdio\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}|https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?)$/),
}).refine(row => !!row.policy || !!row.domain);
export function policyKey(row: z.infer<typeof external>) {
  return JSON.stringify([row.origin, row.endpoint, row.role, row.name]);
}
const timed = z.strictObject({ workflowId: editableWorkflowId, enabled: z.boolean(), trigger: scheduleTrigger });
function unique(items: { name: string; role: string }[]) {
  return new Set(items.map(row => row.role + ':' + row.name)).size === items.length;
}
export const portableCollections = z.strictObject({
  repos: z.record(workflowKey, portableProject).refine(items => Object.keys(items).length <= 101 &&
    new Set(Object.values(items).map(row => row.remote.toLowerCase())).size === Object.keys(items).length),
  connections: z.record(sourceKind, connection).refine(items => sourceKind.options.every(source =>
    !items[source].reference || items[source].reference === '${secret:' + source + '}')),
  permissions: z.strictObject({
    browser: z.enum(['ask', 'deny']), tools: z.array(override).max(250).refine(unique),
    external: z.array(external).max(1024).refine(rows => new Set(rows.map(policyKey)).size === rows.length),
  }),
  rules: z.array(portableRule).max(100).refine(items => new Set(items.map(row => row.id)).size === items.length),
  schedules: z.array(timed).max(500).refine(items => new Set(items.map(row => row.workflowId)).size === items.length),
});
