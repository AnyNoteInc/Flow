import { expect, it, vi } from 'vitest';
import type { RunSummary, ServiceConnection } from '@flow/shared';
import { issueComments } from './issue-comments';

const jira = { kind: 'jira', name: 'jira', origin: 'https://jira.test/', projects: ['PAY'],
  auth: { scheme: 'bearer', token: '${secret:company.jira.token}' } } as Extract<ServiceConnection, { kind: 'jira' }>;
const run = (event: object) => ({ id: 'run', event: { source: 'jira', project: 'pay', externalId: 'PAY-12', ...event } }) as unknown as RunSummary;

it('proposes the answer of a process only for the Jira issue it started from', () => {
  const store = { recover: vi.fn(), propose: vi.fn((_owner, _run, _origin, issue: string) => ({ issue })) };
  let owner: string | undefined = 'a'.repeat(64);
  const service = issueComments({ db: { issueComments: store } as never, account: { owner: () => owner },
    jira: () => ({ connection: jira, comment: vi.fn() }), redactor: { containsSecret: text => text.includes('hunter2') }, logs: { log: vi.fn() }, changed: vi.fn() });
  expect(service.propose(run({}), 'Ответ')).toBe('PAY-12');
  expect(store.propose).toHaveBeenCalledWith(owner, 'run', 'process', 'PAY-12', 'Ответ');
  expect(service.propose(run({ source: 'gitlab', externalId: 'mr-5' }), 'Ответ')).toBeUndefined();
  expect(service.propose(run({ source: 'gitlab' }), 'Ответ')).toBeUndefined();
  expect(service.propose(run({ source: 'sentry', externalId: '7' }), 'Ответ')).toBeUndefined();
  expect(() => service.propose(run({ externalId: 'HR-1' }), 'Ответ')).toThrow('Unavailable issue');
  expect(() => service.propose(run({}), 'Пароль hunter2')).toThrow('Unsafe comment');
  owner = undefined;
  expect(service.propose(run({}), 'Ответ')).toBeUndefined();
  expect(store.propose).toHaveBeenCalledTimes(1);
});
