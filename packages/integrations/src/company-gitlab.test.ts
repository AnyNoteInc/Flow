import { expect, it } from 'vitest';
import { ApiFailure, type ApiRequest, type ApiResponse } from './company-api.js';
import type { FileAction } from '@flow/shared';
import { gitlabApi } from './company-gitlab.js';
import project from './fixtures/company/gitlab-project.json' with { type: 'json' };
import branch from './fixtures/company/gitlab-branch.json' with { type: 'json' };
import commit from './fixtures/company/gitlab-commit.json' with { type: 'json' };
import mergeRequest from './fixtures/company/gitlab-merge-request.json' with { type: 'json' };
import notes from './fixtures/company/gitlab-notes.json' with { type: 'json' };
import pipelines from './fixtures/company/gitlab-pipelines.json' with { type: 'json' };
import errors from './fixtures/company/gitlab-errors.json' with { type: 'json' };

// A GitLab that answers with recorded bodies and keeps what was written, so a retry sees the
// first attempt. `lose` drops the answer to a write that GitLab did perform.
const clone = <T>(value: T): T => structuredClone(value);
const json = (status: number, body: unknown): ApiResponse => ({ status, headers: { 'content-type': 'application/json' }, body: clone(body) });
function gitlab(options: { level?: number | null; archived?: boolean; protectedBranches?: boolean } = {}) {
  const branches = new Map<string, typeof branch>();
  const mrs: Array<typeof mergeRequest> = [];
  const thread: Array<{ id: number; body: string }> = [];
  const writes: ApiRequest[] = [];
  const lose = new Set<string>();
  let sha = 0;
  async function transport(request: ApiRequest): Promise<ApiResponse> {
    const { path, method } = request;
    const query = new URLSearchParams(request.query);
    const answer = (response: ApiResponse) => {
      if (method && lose.delete(path.split('/').at(-1)!)) throw new ApiFailure('unreachable');
      return response;
    };
    if (path === 'api/v4/projects/payments%2Fbilling') {
      const access = options.level === undefined ? project.permissions.project_access : options.level === null ? null : { access_level: options.level, notification_level: 3 };
      return json(200, { ...project, archived: !!options.archived, permissions: { ...project.permissions, project_access: access } });
    }
    if (path.startsWith('api/v4/projects/payments%2F')) return json(404, { message: '404 Project Not Found' });
    if (method) writes.push(request);
    const name = /repository\/branches\/(.+)$/.exec(path)?.[1];
    if (name) {
      const found = branches.get(decodeURIComponent(name));
      return found ? json(200, found) : json(404, errors.notFound);
    }
    if (path === 'api/v4/projects/42/repository/commits') {
      const body = request.body as { branch: string; commit_message: string };
      if (options.protectedBranches || (options.level ?? 30) < 30) return json(403, errors.protected);
      if (branches.has(body.branch)) return json(400, errors.branchExists);
      const id = (++sha).toString(16).padStart(40, 'a');
      branches.set(body.branch, { ...clone(branch), name: body.branch, commit: { ...clone(branch.commit), id, message: body.commit_message } });
      return answer(json(201, { ...commit, id, message: body.commit_message }));
    }
    if (path === 'api/v4/projects/42/merge_requests' && !method)
      return json(200, mrs.filter(mr => mr.source_branch === query.get('source_branch') && mr.target_branch === query.get('target_branch') && mr.state === 'opened'));
    if (path === 'api/v4/projects/42/merge_requests') {
      const body = request.body as { source_branch: string; target_branch: string; title: string };
      if (mrs.some(mr => mr.source_branch === body.source_branch && mr.state === 'opened')) return json(409, errors.mrExists);
      const iid = 18 + mrs.length;
      const mr = { ...clone(mergeRequest), ...body, iid, sha: branches.get(body.source_branch)?.commit.id ?? mergeRequest.sha,
        web_url: mergeRequest.web_url.replace(/\d+$/, String(iid)) };
      mrs.push(mr);
      return answer(json(201, mr));
    }
    if (path === 'api/v4/projects/42/merge_requests/18/notes') {
      if (!method) return json(200, [...thread].reverse());
      const note = { ...clone(notes[1]!), id: 9100 + thread.length, body: (request.body as { body: string }).body };
      thread.push(note);
      return answer(json(201, note));
    }
    if (path === 'api/v4/projects/42/merge_requests/18/pipelines') return json(200, pipelines);
    return json(404, { message: '404 Not Found' });
  }
  return { transport, branches, mrs, thread, writes, lose };
}
const actions: FileAction[] = [
  { action: 'update', file_path: 'billing/retry.ts', content: Buffer.from('export const retries = 1;\n').toString('base64'), encoding: 'base64' },
  { action: 'create', file_path: 'billing/retry.test.ts', content: Buffer.from('test();\n').toString('base64'), encoding: 'base64' },
];
const start = '5'.repeat(40);
const delivery = { branch: 'flow/payment-241', start, key: 'run-241:digest-1', message: 'PAY-241: retry the payment once', actions };
const proposal = { branch: 'flow/payment-241', base: 'main', title: 'PAY-241 · Повторная оплата', description: 'Одобрено во «Входящих».' };

it('commits the approved files, opens a merge request and reads its pipeline from recorded answers', async () => {
  const server = gitlab();
  const api = gitlabApi(server.transport);
  const target = await api.project('payments/billing');
  expect(target).toEqual({ id: 42, path: 'payments/billing', defaultBranch: 'main' });
  const made = await api.commit({ project: target, ...delivery });
  expect(made.created).toBe(true);
  expect(server.writes[0]).toMatchObject({ method: 'POST', path: 'api/v4/projects/42/repository/commits', body: {
    branch: 'flow/payment-241', start_sha: start, actions,
    commit_message: 'PAY-241: retry the payment once\n\nFlow-Delivery: run-241:digest-1' } });
  const opened = await api.openMergeRequest({ project: target, ...proposal, sha: made.sha });
  expect(opened).toEqual({ created: true, mr: { iid: 18, title: 'PAY-241 · Повторная оплата', url: 'https://gitlab.example.invalid/payments/billing/-/merge_requests/18' } });
  expect(server.writes[1]).toMatchObject({ body: { source_branch: 'flow/payment-241', target_branch: 'main', remove_source_branch: true } });
  await expect(api.pipeline(target, 18)).resolves.toEqual({ id: 77012, sha: pipelines[0]!.sha, status: 'failed' });
  const note = await api.comment({ project: target, iid: 18, body: 'Проверка прошла.', key: 'run-241:reply' });
  expect(note.created).toBe(true);
  expect(server.thread[0]!.body).toBe('Проверка прошла.\n\n<!-- flow:run-241:reply -->');
});

it('repeats every write after a lost answer without making a second commit, merge request or comment', async () => {
  const server = gitlab();
  const api = gitlabApi(server.transport);
  const target = await api.project('payments/billing');
  server.lose.add('commits');
  await expect(api.commit({ project: target, ...delivery })).rejects.toMatchObject({ kind: 'unreachable' });
  const again = await api.commit({ project: target, ...delivery });
  expect(again.created).toBe(false);
  expect(server.branches.size).toBe(1);
  expect(again.sha).toBe(server.branches.get('flow/payment-241')!.commit.id);

  server.lose.add('merge_requests');
  await expect(api.openMergeRequest({ project: target, ...proposal, sha: again.sha })).rejects.toMatchObject({ kind: 'unreachable' });
  const reopened = await api.openMergeRequest({ project: target, ...proposal, sha: again.sha });
  expect(reopened.created).toBe(false);
  expect(server.mrs).toHaveLength(1);

  server.lose.add('notes');
  await expect(api.comment({ project: target, iid: 18, body: 'Проверка прошла.', key: 'run-241:reply' })).rejects.toBeInstanceOf(ApiFailure);
  await expect(api.comment({ project: target, iid: 18, body: 'Проверка прошла.', key: 'run-241:reply' })).resolves.toMatchObject({ created: false });
  expect(server.thread).toHaveLength(1);
});

it('takes the open merge request when another attempt created it first', async () => {
  const server = gitlab();
  const api = gitlabApi(server.transport);
  const target = await api.project('payments/billing');
  const { sha } = await api.commit({ project: target, ...delivery });
  // Both attempts look before either creates: the second one meets GitLab's 409.
  const first = api.openMergeRequest({ project: target, ...proposal, sha });
  const second = api.openMergeRequest({ project: target, ...proposal, sha });
  const results = await Promise.all([first, second]);
  expect(results.map(item => item.mr.iid)).toEqual([18, 18]);
  expect(results.filter(item => item.created)).toHaveLength(1);
  expect(server.mrs).toHaveLength(1);
});

it('refuses without the rights to write and writes nothing to a branch it did not make', async () => {
  for (const options of [{ level: 20 }, { archived: true }]) {
    const server = gitlab(options);
    await expect(gitlabApi(server.transport).project('payments/billing')).rejects.toMatchObject({ kind: 'permissions' });
    expect(server.writes).toEqual([]);
  }
  const guarded = gitlab({ protectedBranches: true });
  const api = gitlabApi(guarded.transport);
  const target = await api.project('payments/billing');
  await expect(api.commit({ project: target, ...delivery })).rejects.toMatchObject({ kind: 'permissions', status: 403 });
  expect(guarded.branches.size).toBe(0);
  await expect(gitlabApi(guarded.transport).project('payments/ledger')).rejects.toMatchObject({ kind: 'address' });

  const server = gitlab();
  const owner = gitlabApi(server.transport);
  const project = await owner.project('payments/billing');
  server.branches.set('flow/payment-241', clone({ ...branch, commit: { ...branch.commit, message: 'Someone else\'s work' } }));
  await expect(owner.commit({ project, ...delivery })).rejects.toMatchObject({ kind: 'conflict' });
  // Another round of the same run is another delivery: its branch is not rewritten either.
  server.branches.set('flow/payment-241', clone(branch));
  await expect(owner.commit({ project, ...delivery, key: 'run-241:digest-2' })).rejects.toMatchObject({ kind: 'conflict' });
  expect(server.writes).toEqual([]);
});

it('leaves the decision to GitLab when a project shared with a group names no level', async () => {
  const server = gitlab({ level: null });
  await expect(gitlabApi(server.transport).project('payments/billing')).resolves.toMatchObject({ id: 42 });
});

it('accepts only Flow branches, plain keys and file paths inside the repository', async () => {
  const server = gitlab();
  const api = gitlabApi(server.transport);
  const target = await api.project('payments/billing');
  for (const input of [{ branch: 'main' }, { branch: 'flow/../main' }, { branch: 'flow/x.lock' }, { key: 'run 241' }, { start: 'main' },
    { actions: [] }, { actions: [{ action: 'delete', file_path: '../etc/passwd' }] }, { actions: [{ action: 'delete', file_path: '.git/config' }] },
    { actions: [{ action: 'delete', file_path: '/abs' }] }] as Array<Partial<typeof delivery>>)
    await expect(api.commit({ project: target, ...delivery, ...input }), JSON.stringify(input)).rejects.toThrow();
  expect(server.writes).toEqual([]);
});
