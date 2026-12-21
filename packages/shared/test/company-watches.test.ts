import { describe, expect, it } from 'vitest';
import { companyWatchable, gitlabBranchObject, jiraProjectOf, referenceOf, typedReference, watchedProjects, type PollableConnection } from '../src/index.ts';

// S6-17.3e3: the form, the readers and the core agree on names and on what can be watched.
const connections = [
  { kind: 'jira', name: 'jira', origin: 'https://jira.corp.test/', projects: ['PAY', 'OPS_2'], auth: { scheme: 'bearer', token: '${secret:company.jira.token}' } },
  { kind: 'gitlab', name: 'gitlab', origin: 'https://git.corp.test/', projects: ['Shop/checkout.api'], token: '${secret:company.gitlab.token}' },
  { kind: 'sentry', name: 'sentry', origin: 'https://sentry.corp.test/', organization: 'acme', projects: ['checkout'], token: '${secret:company.sentry.token}' },
] as PollableConnection[];

describe('names of company systems', () => {
  it.each([
    ['Готово', 'Gotovo'], ['В работе', 'V-rabote'], ['Щёлково/ЭДО', 'Schelkovo-EDO'], ['In Progress', 'In-Progress'], ['High', 'High'],
    ['Го\u0442ово и\u0306', 'Gotovo-y'], ['完了', 'status-7'],
  ])('writes %s as %s', (name, reference) => { expect(referenceOf(name, 'status-7')).toBe(reference); });
  it('matches what a person types with what the reader sends, and refuses what leaves nothing', () => {
    expect(typedReference('  готово ')).toBe('gotovo');
    expect(typedReference('В работе')).toBe(referenceOf('В работе', 'status-3'));
    expect(typedReference('完了')).toBeUndefined();
    expect(typedReference('unknown')).toBe('unknown');
  });
  it('names projects and issues as events do', () => {
    expect(connections.map(item => watchedProjects(item).map(entry => entry.project))).toEqual([['pay', 'ops_2'], ['shop-checkout-api'], ['checkout']]);
    expect([jiraProjectOf('OPS_2-14'), jiraProjectOf('pay-1'), jiraProjectOf('PAY-0')]).toEqual(['ops_2', undefined, undefined]);
  });
});

describe('objects a company watch may follow', () => {
  const allowed = (source: 'jira' | 'gitlab' | 'sentry', project: string, target: string, condition: object, list = connections) =>
    companyWatchable(list, { source, project, target, condition } as never);
  const status = { event: 'issue.status', value: 'Gotovo' }, reply = { event: 'mr.comment' }, build = { event: 'pipeline.status', value: 'failed' };
  it.each([
    ['jira', 'pay', 'PAY-12', status, true], ['jira', 'ops_2', 'OPS_2-1', { event: 'issue.comment' }, true],
    ['jira', 'pay', 'OPS_2-1', status, false], ['jira', 'hr', 'HR-1', status, false], ['jira', 'pay', 'PAY-open', { event: 'jql.added' }, false],
    ['gitlab', 'shop-checkout-api', 'mr-17', reply, true], ['gitlab', 'shop-checkout-api', gitlabBranchObject('release/2'), build, true],
    ['gitlab', 'shop-checkout-api', gitlabBranchObject('main'), reply, false], ['gitlab', 'other', 'mr-17', reply, false],
    ['sentry', 'checkout', '7', { event: 'issue.regression' }, false],
  ] as const)('%s %s %s %o: %s', (source, project, target, condition, expected) => { expect(allowed(source, project, target, condition)).toBe(expected); });
  it('allows nothing without the connection', () => { expect(allowed('jira', 'pay', 'PAY-12', status, connections.slice(1))).toBe(false); });
});
