import { describe, expect, it } from 'vitest';
import {
  observationInput, observationRule, observationSubject, observationTools, ruleText, subjectFromText, subjectLink, subjectText, watchDefinition, waitParameters,
  workflowDocument, connectSteps, type GraphNode, type ObservationSubject,
} from '../src/index.ts';
import { z } from 'zod';

const subject = (text: string) => {
  const found = subjectFromText(text);
  return 'subject' in found ? found.subject : found.refused;
};
const page = (url: string) => ({ kind: 'page', url, login: false });

describe('a pasted link', () => {
  it.each([
    ['https://github.com/owner/repo/pull/17', { kind: 'github', repository: 'owner/repo', item: 'pull', ref: '17' }],
    ['https://github.com/owner/repo/pull/17/files?w=1#diff', { kind: 'github', repository: 'owner/repo', item: 'pull', ref: '17' }],
    ['  github.com/owner/repo/issues/5 ', { kind: 'github', repository: 'owner/repo', item: 'issue', ref: '5' }],
    ['https://github.com/owner/repo', { kind: 'github', repository: 'owner/repo', item: 'branch', ref: 'HEAD' }],
    ['https://github.com/owner/repo/tree/feature/one', { kind: 'github', repository: 'owner/repo', item: 'branch', ref: 'feature/one' }],
    ['https://github.com/owner/repo/releases', { kind: 'github', repository: 'owner/repo', item: 'release', ref: 'latest' }],
    ['https://github.com/owner/repo/releases/tag/v1.2.0', { kind: 'github', repository: 'owner/repo', item: 'release', ref: 'v1.2.0' }],
    ['https://git.example.com/group/sub/app/-/merge_requests/8/diffs', { kind: 'gitlab', origin: 'https://git.example.com', project: 'group/sub/app', item: 'merge_request', ref: '8', login: false }],
    ['https://git.example.com/group/app/-/pipelines/901', { kind: 'gitlab', origin: 'https://git.example.com', project: 'group/app', item: 'pipeline', ref: '901', login: false }],
    ['https://git.example.com/group/app/-/tree/release/2.0', { kind: 'gitlab', origin: 'https://git.example.com', project: 'group/app', item: 'branch', ref: 'release/2.0', login: false }],
    ['https://jira.example.com/browse/PAY-241', { kind: 'jira', origin: 'https://jira.example.com', issue: 'PAY-241', login: false }],
    ['https://example.com/jira/browse/PAY-241?focusedId=1', { kind: 'jira', origin: 'https://example.com/jira', issue: 'PAY-241', login: false }],
    ['https://jira.example.com/secure/RapidBoard.jspa?rapidView=1&selectedIssue=PAY-7', { kind: 'jira', origin: 'https://jira.example.com', issue: 'PAY-7', login: false }],
    ['https://grafana.example.com/d/abc-1/errors?orgId=1&var-service=pay&var-service=mail&viewPanel=panel-4&from=now-6h&to=now',
      { kind: 'grafana', origin: 'https://grafana.example.com', dashboard: 'abc-1', panel: 4, variables: { service: ['pay', 'mail'] }, from: 'now-6h', login: false }],
    ['https://example.com/grafana/d-solo/abc/x?panelId=2', { kind: 'grafana', origin: 'https://example.com/grafana', dashboard: 'abc', panel: 2, variables: {}, login: false }],
    ['https://example.com/d/topic', page('https://example.com/d/topic')],
    ['https://example.com/list?state=opened', page('https://example.com/list?state=opened')],
    ['http://127.0.0.1:8080/status', page('http://127.0.0.1:8080/status')],
    ['https://github.com/owner/repo/wiki', page('https://github.com/owner/repo/wiki')],
    ['https://github.com/orgs/owner/people', page('https://github.com/orgs/owner/people')],
  ])('%s', (text, expected) => { expect(subject(text)).toEqual(expected); });

  it.each([
    ['http://example.com/', 'address'], ['file:///etc/hosts', 'address'], ['javascript:alert(1)', 'address'], ['PAY-241', 'address'], ['', 'address'],
    ['https://example.com/a b', 'address'], ['https://user:pass@example.com/', 'secret'], ['https://example.com/?access_token=1', 'secret'],
    ['https://example.com/x#token=abc', 'secret'], ['https://example.com/auth/callback?x=1', 'secret'], ['https://example.com/ghp_abcdefghijkl', 'secret'],
  ])('refuses %s', (text, reason) => { expect(subject(text)).toBe(reason); });

  it('keeps the address the same when the link is opened and pasted again', () => {
    for (const text of ['https://github.com/owner/repo/pull/17', 'https://github.com/owner/repo/tree/a/b', 'https://github.com/owner/repo/releases/latest',
      'https://git.example.com/group/app/-/tree/x/y', 'https://jira.example.com/jira/browse/PAY-1',
      'https://grafana.example.com/d/abc?var-a=1+2&from=now-1h&to=now&viewPanel=3']) {
      const first = subject(text) as ObservationSubject;
      expect(subject(subjectLink(first)!)).toEqual(first);
      expect(subjectText(first)).toBe(subjectLink(first));
    }
  });
});

const base = { version: 2, title: 'PR 17', everyMinutes: 15, repeat: false, action: { kind: 'notify' } } as const;
it('accepts only a rule and a pace the subject can keep', () => {
  const pull = { kind: 'github', repository: 'owner/repo', item: 'pull', ref: '17' };
  const ok = (value: unknown) => observationInput.safeParse(value).success;
  expect(ok({ ...base, subject: pull, rule: { kind: 'status', fact: 'state', is: 'merged' } })).toBe(true);
  expect(ok({ ...base, subject: pull, rule: { kind: 'status', fact: 'status', is: 'merged' } })).toBe(false);
  expect(ok({ ...base, subject: { ...pull, item: 'issue' }, rule: { kind: 'changed', fact: 'checks' } })).toBe(false);
  expect(ok({ ...base, subject: pull, everyMinutes: 4, rule: { kind: 'changed' } })).toBe(false);
  expect(ok({ ...base, subject: page('https://example.com/'), rule: { kind: 'changed' } })).toBe(true);
  expect(ok({ ...base, subject: page('https://example.com/'), rule: { kind: 'status', fact: 'state', is: 'merged' } })).toBe(false);
  expect(ok({ ...base, subject: page('https://example.com/'), rule: { kind: 'changed', fact: 'commit' } })).toBe(false);
  expect(ok({ ...base, subject: { ...page('https://example.com/'), login: true }, rule: { kind: 'changed' }, everyMinutes: 5 })).toBe(false);
  const board = { kind: 'grafana', origin: 'https://grafana.example.com', dashboard: 'a', variables: {}, login: false };
  expect(observationSubject.safeParse(board).success).toBe(true);
  expect(ok({ ...base, subject: board, rule: { kind: 'changed' } })).toBe(false);
  expect(ok({ ...base, subject: { ...board, panel: 2 }, rule: { kind: 'number', op: 'above', value: 5 } })).toBe(true);
  expect(ok({ ...base, title: 'ключ ghp_abcdefghijkl', subject: pull, rule: { kind: 'changed' } })).toBe(false);
  expect(ok({ ...base, subject: { kind: 'tool', server: 'x', tool: 'find', arguments: { q: 'Bearer abcdefghijkl' } }, everyMinutes: 30, rule: { kind: 'changed' } })).toBe(false);
  expect(ruleText({ kind: 'number', after: 'Ошибок', op: 'above', value: 1.5 })).toBe('число после «Ошибок» станет больше 1,5');
});

it('gives an agent no way to name a file, a repository or a program', () => {
  const create = observationTools.watch_create;
  expect(create.safeParse({ title: 'PR', link: 'https://github.com/o/r/pull/1', rule: { kind: 'changed' } }).success).toBe(true);
  expect(create.safeParse({ title: 'x', tool: { name: 'ext_docs__find', arguments: { q: 1 } }, rule: { kind: 'changed' } }).success).toBe(true);
  expect(create.safeParse({ title: 'x', rule: { kind: 'changed' } }).success).toBe(false);
  for (const value of [{ kind: 'path', pick: crypto.randomUUID(), shown: 'x', type: 'file' }, { kind: 'app', bundle: 'com.apple.Notes', name: 'Notes' }])
    expect(create.safeParse({ title: 'x', link: 'https://e.com/', subject: value, rule: { kind: 'changed' } }).success).toBe(false);
  for (const schema of Object.values(observationTools)) expect(z.toJSONSchema(schema, { io: 'input' }).type).toBe('object');
});

it('keeps the old wait step and its spelling and adds the wait for any subject', () => {
  const old = { source: 'gitlab', target: 'mr-17', timeoutMinutes: 60 };
  expect(JSON.stringify(waitParameters.parse(old))).toBe(JSON.stringify(old));
  const next = { subject: page('https://example.com/'), rule: { kind: 'contains', text: 'готово' }, everyMinutes: 15, timeoutMinutes: 60 };
  expect(waitParameters.parse(next)).toEqual(next);
  expect(waitParameters.safeParse({ ...next, everyMinutes: 1 }).success).toBe(false);
  expect(waitParameters.safeParse({ ...old, ...next }).success).toBe(false);
  const nodes: GraphNode[] = [
    { id: 'a', name: 'Анализ', type: 'agent', position: [0, 0], parameters: { role: 'analyst', model: 'default', prompt: 'Проверь' } },
    { id: 'b', name: 'Ждать', type: 'wait', position: [1, 0], parameters: waitParameters.parse(next) },
  ];
  expect(workflowDocument.safeParse({ schemaVersion: 1, id: 'p', name: 'P', project: 'billing', trigger: { kind: 'manual' }, nodes, connections: connectSteps(nodes) }).success).toBe(true);
  expect(watchDefinition.safeParse({ ...next, version: 2 }).success).toBe(false);
});

it('takes no text, address or key with something nobody can see, and no signed link', () => {
  const words = (text: string) => observationRule.safeParse({ kind: 'words', text }).success;
  const link = (url: string) => observationSubject.safeParse(page(url)).success;
  const args = (value: object) => observationSubject.safeParse({ kind: 'tool', server: 'docs', tool: 'find', arguments: value }).success;
  const tag = String.fromCodePoint(0xe0041), rtl = '\u202e', gap = '\u200b';
  expect([words('назвали дату'), link('https://example.com/a?b=1'), args({ q: 'дата' })]).toEqual([true, true, true]);
  expect([words('дату' + tag), args({ q: 'дата' + tag }), args({ ['q' + gap]: 1 }), args({ deep: [{ q: rtl }] })]).toEqual([false, false, false, false]);
  expect(['https://example.com/' + rtl + 'gro.knab', 'https://exam' + gap + 'ple.com/', 'https://ex\u0430mple.com/', 'https://store.example.com/f?sv=1&sig=abc']
    .map(link)).toEqual([false, false, false, false]);
  expect(subjectFromText('https://пример.рф/план')).toMatchObject({ subject: { url: expect.stringMatching(/^https:\/\/xn--/) } });
  expect(observationSubject.safeParse({ kind: 'path', pick: crypto.randomUUID(), shown: '~/a' + rtl + 'txt', type: 'file' }).success).toBe(false);
});
