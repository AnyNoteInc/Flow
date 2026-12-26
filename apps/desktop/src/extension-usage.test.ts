import { expect, it } from 'vitest';
import { sampleArea } from '@flow/integrations';
import { communicationGraph, connectSteps, copyGraph, dailyMailGraph, summaryGraph, workflowDocument, type ServiceCheck, type WorkflowDocument } from '@flow/shared';
import { connectionChecks, extensionUsageOf, loadedSkillNames, type UsageSources } from './extension-usage';

const { trigger } = sampleArea('mattermost');
const summary = summaryGraph('morning', 'billing-api', 'billing');
const notice = communicationGraph('notice', 'billing-api', trigger, { target: 'notice', connection: 'mm-notices', room: 'pay-dev' });
function withReviewer(graph: WorkflowDocument): WorkflowDocument {
  const nodes = [...graph.nodes];
  nodes.splice(2, 0, { id: 'review', name: 'Ревью', type: 'agent', position: [400, 0],
    parameters: { role: 'reviewer', model: 'default', prompt: 'Проверь сводку и не раскрывай секреты.' } });
  return workflowDocument.parse({ ...graph, nodes, connections: connectSteps(nodes) });
}
const reviewed = withReviewer(summaryGraph('reviewed', 'shop', 'billing'));
const check: ServiceCheck = { name: 'sentry', result: 'ok', checkedAt: '2026-12-25T10:00:00.000+03:00' };

function sources(patch: Partial<UsageSources> = {}): UsageSources {
  return {
    graphs: () => [
      { id: 'morning', draft: null, published: summary },
      { id: 'notice', draft: notice, published: null },
      // Only the draft adds the reviewer: the published version is still a plain summary.
      { id: 'reviewed', draft: reviewed, published: summaryGraph('reviewed', 'shop', 'billing') },
    ],
    repositories: () => [{ id: 'shop', agents: ['developer', 'reviewer'], workflows: ['reviewed'] }],
    profiles: () => [
      { kind: 'profile', name: 'reviewer', skills: ['checklist'], mcp: ['docs'], ready: true },
      { kind: 'skill', name: 'checklist', skills: [], mcp: [], ready: true },
      { kind: 'skill', name: 'unused', skills: [], mcp: [], ready: true },
    ],
    loadedSkills: () => [],
    servers: () => [
      { origin: { kind: 'user' }, name: 'docs', roles: ['reviewer'], projects: [], workflows: [] },
      { origin: { kind: 'user' }, name: 'wiki', roles: ['chat', 'analyst'], projects: [], workflows: ['morning'] },
      { origin: { kind: 'user' }, name: 'search', roles: ['chat'], projects: [], workflows: [] },
    ],
    chat: [],
    connections: () => ['sentry', 'mm-notices', 'jira'],
    comms: () => [
      { channel: 'mattermost', connection: trigger.connection, enabled: true },
      { channel: 'mail', connection: 'jira', enabled: false },
    ],
    checks: new Map([['sentry', check]]),
    ...patch,
  };
}

it('finds the workflows, repositories and profiles of each role, skill, server and connection', () => {
  const usage = extensionUsageOf(sources());
  const users = <T extends { users: unknown[] }>(items: T[], pick: (item: T) => boolean) => items.find(pick)?.users;
  expect(users(usage.roles, item => item.role === 'analyst')).toEqual([
    { kind: 'workflow', id: 'morning', name: 'Утренняя сводка', state: 'published' },
    { kind: 'workflow', id: 'notice', name: 'Уточнить срок', state: 'draft' },
    { kind: 'workflow', id: 'reviewed', name: 'Утренняя сводка', state: 'published' },
  ]);
  const reviewer = [
    { kind: 'workflow', id: 'reviewed', name: 'Утренняя сводка', state: 'draft' },
    { kind: 'repository', id: 'shop' },
    { kind: 'profile', name: 'reviewer' },
  ];
  expect(users(usage.roles, item => item.role === 'reviewer')).toEqual(reviewer);
  expect(users(usage.roles, item => item.role === 'developer')).toEqual([{ kind: 'repository', id: 'shop' }]);
  // A skill reaches workflows and repositories through the profile of its role.
  expect(usage.skills).toEqual([
    { name: 'checklist', users: [{ kind: 'profile', name: 'reviewer' }, reviewer[0], reviewer[1]] },
    { name: 'unused', users: [] },
  ]);
  expect(users(usage.servers, item => item.name === 'docs')).toEqual([reviewer[0], { kind: 'profile', name: 'reviewer' }]);
  // In the training build a step gets a server only through its role's profile: no analyst profile names wiki.
  expect(users(usage.servers, item => item.name === 'wiki')).toEqual([]);
  expect(users(usage.servers, item => item.name === 'search')).toEqual([]);
  expect(usage.connections).toEqual([
    { name: 'sentry', lastCheck: check, users: [
      { kind: 'workflow', id: 'morning', name: 'Утренняя сводка', state: 'published' },
      { kind: 'workflow', id: 'reviewed', name: 'Утренняя сводка', state: 'published' },
    ] },
    { name: 'mm-notices', users: [{ kind: 'workflow', id: 'notice', name: 'Уточнить срок', state: 'draft' }] },
    // A switched off subscription does not use its connection.
    { name: 'jira', users: [] },
    { name: trigger.connection, users: [{ kind: 'workflow', id: 'notice', name: 'Уточнить срок', state: 'draft' },
      { kind: 'comms', channel: 'mattermost' }] },
  ]);
  // Only ids and names: no prompt, room, path or address of a graph or a server.
  const text = JSON.stringify(usage);
  for (const leak of ['Сгруппируй', 'Проверь', 'pay-dev', 'billing-api', '://', '/', 'SKILL']) expect(text).not.toContain(leak);
});

it('shows the live build its loaded skills and chat servers without any profile', () => {
  const usage = extensionUsageOf(sources({ profiles: undefined, chat: ['personal', 'mcp'],
    loadedSkills: () => loadedSkillNames(['AGENTS.md', 'skills/release-notes/SKILL.md', 'skills/release-notes/scripts/run.sh', 'mcp/docs.toml']) }));
  expect(usage.skills).toEqual([{ name: 'release-notes', users: [] }]);
  expect(usage.roles.find(item => item.role === 'reviewer')?.users).toEqual([
    { kind: 'workflow', id: 'reviewed', name: 'Утренняя сводка', state: 'draft' }, { kind: 'repository', id: 'shop' }]);
  expect(usage.servers.find(item => item.name === 'search')?.users).toEqual([{ kind: 'chat', route: 'personal' }, { kind: 'chat', route: 'mcp' }]);
  // The workflow restriction keeps the server out of other analyst workflows, and out of the chats.
  expect(usage.servers.find(item => item.name === 'wiki')?.users).toEqual([{ kind: 'workflow', id: 'morning', name: 'Утренняя сводка', state: 'published' }]);
});

it('follows the server layers, the processes without servers and refuses reserved skill names', () => {
  const usage = extensionUsageOf(sources({ profiles: undefined, graphs: () => [{ id: 'mail-copy', draft: null, published: copyGraph(dailyMailGraph(), 'mail-copy', 'Письма') }], servers: () => [
    { origin: { kind: 'user' }, name: 'docs', roles: ['reviewer'], projects: [], workflows: [] },
    // The repository layer replaces the unbound one in its project.
    { origin: { kind: 'repo', key: 'shop' }, name: 'docs', roles: ['developer'], projects: ['shop'], workflows: [] },
    { origin: { kind: 'user' }, name: 'wiki', roles: ['analyst'], projects: [], workflows: ['mail-copy'] },
  ] }));
  expect(usage.servers.find(item => item.name === 'docs')?.users).toEqual([{ kind: 'repository', id: 'shop' }]);
  // A tab in a process name is shown as a space instead of breaking the answer.
  const tabbed = extensionUsageOf(sources({ graphs: () => [{ id: 'morning', draft: null, published: { ...summary, name: 'Утро\tпочта' } }] }));
  expect(tabbed.roles.find(item => item.role === 'analyst')?.users).toEqual([{ kind: 'workflow', id: 'morning', name: 'Утро почта', state: 'published' }]);
  expect(usage.servers.find(item => item.name === 'wiki')?.users).toEqual([]);
  // One skill file with a reserved name does not break the whole answer.
  expect(loadedSkillNames(['skills/aux/SKILL.md', 'skills/constructor/SKILL.md', 'skills/notes/SKILL.md'])).toEqual(['notes']);
});

it('gives a step a server only through the confirmed profile of its project', () => {
  const reviewer = { kind: 'profile' as const, name: 'reviewer', skills: [], mcp: ['docs'], ready: true };
  const docs = (patch: Partial<UsageSources>) => extensionUsageOf(sources(patch)).servers.find(item => item.name === 'docs')?.users;
  // The repository layer of «shop» has its own reviewer profile without the server: its workflow does not get it.
  expect(docs({ profiles: project => [project === 'shop' ? { ...reviewer, mcp: [] } : reviewer] })).toEqual([{ kind: 'profile', name: 'reviewer' }]);
  // A changed profile waiting for confirmation runs nothing yet.
  expect(docs({ profiles: () => [{ ...reviewer, ready: false }] })).toEqual([{ kind: 'profile', name: 'reviewer' }]);
  // A name that turns into a key after a tab becomes a space is dropped, not the whole answer.
  const odd = extensionUsageOf(sources({ graphs: () => [{ id: 'morning', draft: null, published: { ...summary, name: '-----BEGIN\tPRIVATE KEY-----' } }] }));
  expect(odd.roles.find(item => item.role === 'analyst')?.users).toEqual([]);
});

it('keeps the last check in memory and forgets it when the connection changes', async () => {
  let revision = 1;
  const checks = connectionChecks(name => name === 'sentry' ? revision : undefined);
  await checks.check('sentry', () => check);
  expect(checks.results.get('sentry')).toEqual(check);
  checks.forget('sentry');
  expect(checks.results.has('sentry')).toBe(false);
  // A check that overlapped a change describes the old settings: it is returned but not kept.
  await checks.check('sentry', () => { revision++; return check; });
  expect(checks.results.has('sentry')).toBe(false);
  await checks.check('sentry', async () => { checks.forget('jira'); return check; });
  expect(checks.results.has('sentry')).toBe(false);
  // An unknown connection is not remembered.
  await checks.check('gone', () => ({ ...check, name: 'gone' }));
  expect(checks.results.has('gone')).toBe(false);
});
