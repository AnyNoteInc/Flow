import { deliveryTarget, gitRevision, gitlabResponse, pushReceipt, mergeRequest, runId,
  type Delivery, type DeliveryTarget, type MergeRequest, type RunSummary } from '@flow/shared';
import { isDeepStrictEqual } from 'node:util';
import recorded from './fixtures/gitlab.json' with { type: 'json' };

export function replayTarget(id: string) {
  return deliveryTarget.parse({ repository: 'demo/billing', branch: 'flow/payment-' + runId.parse(id),
    base: 'main', channel: 'pay-dev' });
}

function replayMrTitle(issue: string) {
  if (!/^PAY-[1-9][0-9]{0,11}$/.test(issue)) throw new Error('Unsupported sample issue');
  return issue + ' · Повторная оплата';
}

const replayMergeRequest = mergeRequest.refine(mr =>
  mr.url === 'https://gitlab.invalid/demo/billing/-/merge_requests/' + mr.iid);

export function authorizeReplayDelivery(run: RunSummary, target: DeliveryTarget, receipt?: Delivery) {
  const { issue, source, project } = run.event;
  if (run.workflowId !== 'sentry-fix' || source !== 'sentry' || project !== 'billing' ||
      !issue || issue.shortId !== 'PAY-' + issue.externalId || !/^PAY-[1-9][0-9]{0,11}$/.test(issue.shortId) ||
      !isDeepStrictEqual(target, replayTarget(run.id))) throw new Error('Missing delivery authorization');
  if (!receipt) return;
  if (receipt.mode !== 'replay' || !isDeepStrictEqual(receipt.target, target) ||
      (receipt.stage !== 'push' && (!replayMergeRequest.safeParse(receipt.mr).success ||
        receipt.mr.title !== replayMrTitle(issue.shortId)))) throw new Error('Invalid replay receipt');
}

interface Branch {
  key: string;
  branch: string;
  project: string;
  sha: string;
}
interface Open extends Branch {
  method: 'POST';
  path: '/api/v4/projects/demo%2Fbilling/merge_requests';
  body: { source_branch: string; target_branch: string; title: string };
}
export interface RecordedGitLab {
  push(request: Branch): unknown;
  open(request: Open): unknown;
}
interface Input {
  runId: string;
  commit: string;
  target: DeliveryTarget;
}

// TODO(open-question-5): actual provider and authorized repositories are unknown.
// This test transport has no socket, credential, URL option or repository path.
export const recordedGitLab: RecordedGitLab = {
  push: ({ branch, sha }) => ({ ...recorded.push, ref: 'refs/heads/' + branch, after: sha }),
  open: ({ body, sha }) => {
    const iid = Number(/^PAY-([1-9][0-9]*) /.exec(body.title)?.[1]);
    return {
      ...recorded.mergeRequest, ...body, sha, iid,
      web_url: recorded.mergeRequest.web_url.replace(/[0-9]+$/, String(iid)),
    };
  },
};

export function gitlabClient(transport: RecordedGitLab) {
  function key(input: Input, operation: string): Branch {
    const target = deliveryTarget.parse(input.target);
    if (!isDeepStrictEqual(target, replayTarget(input.runId))) throw new Error('Unexpected branch');
    return { project: target.repository, branch: target.branch, key: input.runId + ':' + operation,
      sha: gitRevision.parse(input.commit) };
  }
  return {
    push(input: Input) {
      const request = key(input, 'push');
      const ack = pushReceipt.parse(transport.push({ ...request }));
      if (ack.after !== request.sha || ack.ref !== 'refs/heads/' + request.branch || ack.project !== request.project) {
        throw new Error('Wrong push receipt');
      }
    },
    open(input: Input & { issue: string }) {
      const request = key(input, 'mr');
      const title = replayMrTitle(input.issue);
      const response = gitlabResponse.parse(transport.open({
        ...request, method: 'POST', path: '/api/v4/projects/demo%2Fbilling/merge_requests',
        body: { source_branch: request.branch, target_branch: input.target.base, title },
      }));
      if (response.source_branch !== request.branch || response.target_branch !== input.target.base ||
          response.title !== title || response.sha !== request.sha) throw new Error('Wrong MR');
      return replayMergeRequest.parse({ iid: response.iid, url: response.web_url, title: response.title });
    },
  };
}

export function mattermostDraft(approvedText: string, mr: MergeRequest) {
  if (!approvedText.trim() || approvedText.length > 2000) throw new Error('Invalid draft');
  return approvedText + '\n\n' + replayMergeRequest.parse(mr).url;
}
