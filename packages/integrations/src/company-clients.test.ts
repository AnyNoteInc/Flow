import { expect, it } from 'vitest';
import { ApiFailure, type ApiRequest, type ApiResponse } from './company-api.js';
import { jiraApi, jiraCommentDigest } from './company-jira.js';
import { sentryApi } from './company-sentry.js';
import jiraIssue from './fixtures/company/jira-issue.json' with { type: 'json' };
import jiraComment from './fixtures/company/jira-comment.json' with { type: 'json' };
import sentryEvent from './fixtures/company/sentry-event.json' with { type: 'json' };

const json = (status: number, body: unknown): ApiResponse => ({ status, headers: { 'content-type': 'application/json' }, body: structuredClone(body) });

function jira(options: { canComment?: boolean } = {}) {
  const comments: Array<typeof jiraComment> = [];
  const writes: ApiRequest[] = [];
  let lose = false;
  async function transport(request: ApiRequest): Promise<ApiResponse> {
    if (request.path === 'rest/api/2/issue/PAY-241') return json(200, jiraIssue);
    if (request.path === 'rest/api/2/issue/PAY-241/comment' && !request.method) return json(200, { startAt: 0, total: comments.length, comments: [...comments].reverse() });
    if (request.path === 'rest/api/2/issue/PAY-241/comment') {
      writes.push(request);
      if (options.canComment === false) return json(403, { errorMessages: ['You do not have the permission to comment on this issue.'] });
      const body = request.body as { body: string; properties: typeof jiraComment.properties };
      comments.push({ ...structuredClone(jiraComment), id: String(20_002 + comments.length), body: body.body, properties: body.properties });
      if (lose) { lose = false; throw new ApiFailure('unreachable'); }
      return json(201, comments.at(-1));
    }
    return json(404, { errorMessages: ['Issue Does Not Exist'] });
  }
  return { transport, comments, writes, loseNext() { lose = true; } };
}
const text = 'Исправление в MR !18, проверка прошла.';
const approval = { key: 'run-241:jira', digest: jiraCommentDigest('PAY-241', text) };

it('reads a Jira issue as the card shows it', async () => {
  await expect(jiraApi(jira().transport).issue('PAY-241')).resolves.toEqual({
    key: 'PAY-241', summary: 'Повторная оплата падает на пустой сумме', status: 'In Progress', type: 'Bug', priority: 'High', assignee: 'Иван Иванов',
  });
  await expect(jiraApi(jira().transport).issue('PAY-999')).rejects.toMatchObject({ kind: 'address' });
  await expect(jiraApi(jira().transport).issue('pay-241')).rejects.toThrow();
});

it('comments in Jira only with the approved text, once, also after a lost answer', async () => {
  const server = jira();
  const api = jiraApi(server.transport);
  // A text that differs from the approved one, or an approval of another issue, is not sent.
  await expect(api.comment({ issue: 'PAY-241', body: text + ' Ещё.', approval })).rejects.toThrow('approved');
  await expect(api.comment({ issue: 'PAY-241', body: text, approval: { ...approval, digest: jiraCommentDigest('PAY-242', text) } })).rejects.toThrow('approved');
  expect(server.writes).toEqual([]);

  server.loseNext();
  // The answer was lost: Jira may still be working on it, so the next step only looks.
  await expect(api.comment({ issue: 'PAY-241', body: text, approval })).rejects.toMatchObject({ kind: 'unconfirmed' });
  await expect(api.comment({ issue: 'PAY-241', body: text, approval, confirm: true })).resolves.toEqual({ id: '20002', created: false });
  await expect(api.comment({ issue: 'PAY-241', body: text, approval })).resolves.toEqual({ id: '20002', created: false });
  expect(server.comments).toHaveLength(1);
  expect(server.writes[0]).toMatchObject({ method: 'POST', body: { body: text, properties: [{ key: 'flow.delivery', value: { key: 'run-241:jira' } }] } });

  const second = { key: 'run-241:jira-2', digest: jiraCommentDigest('PAY-241', 'Закрываем.') };
  await expect(api.comment({ issue: 'PAY-241', body: 'Закрываем.', approval: second })).resolves.toMatchObject({ created: true });
  expect(server.comments).toHaveLength(2);
  const third = { key: 'run-241:jira-3', digest: jiraCommentDigest('PAY-241', 'Ещё одно.') };
  await expect(api.comment({ issue: 'PAY-241', body: 'Ещё одно.', approval: third, confirm: true })).rejects.toMatchObject({ kind: 'unconfirmed' });
  expect(server.comments).toHaveLength(2);
});

it('refuses a Jira comment without the right to comment', async () => {
  const server = jira({ canComment: false });
  await expect(jiraApi(server.transport).comment({ issue: 'PAY-241', body: text, approval })).rejects.toMatchObject({ kind: 'permissions', status: 403 });
  expect(server.comments).toEqual([]);
});

it('reduces the latest Sentry event to exceptions, frames and safe tags', async () => {
  const requests: ApiRequest[] = [];
  const api = sentryApi(async request => { requests.push(request); return json(200, sentryEvent); }, 'acme');
  const summary = await api.latestEvent('4241');
  expect(requests).toEqual([{ path: 'api/0/organizations/acme/issues/4241/events/latest/', query: [] }]);
  expect(summary).toEqual({
    issue: '4241', event: '0f3c4a7b9d2e4f1a8b6c5d4e3f2a1b0c', at: '2026-12-20T07:00:06.000Z', platform: 'node',
    exceptions: [
      { type: 'TypeError', value: 'Cannot read properties of undefined (reading \'amount\')', frames: [
        { file: 'node:internal/process/task_queues', function: 'processTicksAndRejections', line: 95, inApp: false },
        { file: 'billing/http.ts', function: 'handleRetry', line: 41, inApp: true },
        { file: 'billing/retry.ts', function: 'retryPayment', line: 17, inApp: true },
      ] },
      { type: 'AuthError', value: 'Скрыто: похоже на секрет', frames: [] },
    ],
    tags: [{ key: 'environment', value: 'production' }, { key: 'release', value: 'billing@4.18.2' }, { key: 'transaction', value: 'POST /payments/:id/retry' }],
  });
  expect(JSON.stringify(summary)).not.toMatch(/glpat|4111|client@|198\.51|cookie|session|bank\./);
  const other = sentryApi(async () => json(200, { ...sentryEvent, groupID: '9999' }), 'acme');
  await expect(other.latestEvent('4241')).rejects.toMatchObject({ kind: 'incompatible' });
  await expect(api.latestEvent('../4241')).rejects.toThrow();
});
