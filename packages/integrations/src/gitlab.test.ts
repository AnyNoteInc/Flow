import { randomUUID } from 'node:crypto';
import { replayTarget } from '@flow/shared';
import { expect, it, vi } from 'vitest';
import { gitlabClient, mattermostDraft, recordedGitLab } from './gitlab.js';

const runId = randomUUID();
const input = { runId, commit: 'e'.repeat(40), target: replayTarget(runId), issue: 'PAY-241' };

it('replays the approved GitLab request and only prepares a local Mattermost message', () => {
  const push = vi.fn(recordedGitLab.push);
  const open = vi.fn(recordedGitLab.open);
  const client = gitlabClient({ push, open });
  client.push(input);
  const mr = client.open(input);
  expect(push).toHaveBeenCalledExactlyOnceWith({
    sha: input.commit, project: 'demo/billing', key: runId + ':push', branch: input.target.branch,
  });
  expect(open).toHaveBeenCalledExactlyOnceWith({
    sha: input.commit, project: 'demo/billing', key: runId + ':mr', branch: input.target.branch,
    method: 'POST', path: '/api/v4/projects/demo%2Fbilling/merge_requests',
    body: { source_branch: input.target.branch, target_branch: 'main', title: 'PAY-241 · Повторная оплата' },
  });
  expect(mattermostDraft('Ответ', mr)).toBe('Ответ\n\nhttps://gitlab.invalid/demo/billing/-/merge_requests/241');
  expect(() => mattermostDraft('', mr)).toThrow();
  expect(() => mattermostDraft('Текст', { ...mr, url: 'https://example.invalid' })).toThrow();
});

it('prevents a changed branch, sample issue or revision from reaching the transport', () => {
  const push = vi.fn(recordedGitLab.push);
  const open = vi.fn(recordedGitLab.open);
  const client = gitlabClient({ push, open });
  expect(() => client.push({ ...input, target: replayTarget(randomUUID()) })).toThrow();
  expect(() => client.push({ ...input, commit: 'main' })).toThrow();
  expect(() => client.open({ ...input, issue: 'PAY-ABC' })).toThrow();
  expect(push).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

it('checks every acknowledgment against the requested SHA, title, target and allowed host', () => {
  for (const changed of [{ after: 'c'.repeat(40) }, { ref: 'refs/heads/main' }, { project: 'different' }]) {
    const client = gitlabClient({ ...recordedGitLab, push: request => ({
      ...recordedGitLab.push(request) as object, ...changed,
    }) });
    expect(() => client.push(input)).toThrow();
  }
  for (const changed of [{ sha: 'c'.repeat(40) }, { state: 'closed' }, { source_branch: replayTarget(randomUUID()).branch },
    { target_branch: 'prod' }, { title: 'different' }, { iid: 42 }, { web_url: 'https://example.invalid/path' }]) {
    const client = gitlabClient({ ...recordedGitLab, open: request => ({
      ...recordedGitLab.open(request) as object, ...changed,
    }) });
    expect(() => client.open(input)).toThrow();
  }
});
