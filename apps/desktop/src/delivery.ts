import { localProject } from './access';
import { isDeepStrictEqual } from 'node:util';
import { gitlabClient, mattermostDraft, recordedGitLab, type RecordedGitLab } from '@flow/integrations';
import type { Storage } from '@flow/db';
import type { RehearsalOptions, WorkResult } from '@flow/engine';
import type { Delivery, DeliveryTarget, InboxItem, RunSummary } from '@flow/shared';

/** The run still holds exactly the change that was approved. */
export function approvedWork(proof: ReturnType<Storage['deliveries']['approved']>, work: WorkResult, branch: string, digest: string) {
  const { content, target } = proof;
  if (proof.digest !== digest || content.diff !== work.diff || content.round !== work.round ||
      content.report !== work.report || content.review !== work.review || !isDeepStrictEqual(content.proof, work.proof) ||
      !isDeepStrictEqual(content.verification, work.verification) || !isDeepStrictEqual(content.tests, work.tests) ||
      work.branch !== branch || target.branch !== branch) throw new Error('Reviewed changes differ');
}

/**
 * S8-04: the released app delivers nothing any more, but it still shows what an older «Поток» delivered to a company GitLab.
 * Every receipt is checked when it is read.
 */
export function authorizeOldDelivery(run: RunSummary, target: DeliveryTarget, receipt?: Delivery) {
  if (run.workflowId !== 'sentry-fix' || !run.event.issue || target.branch !== 'flow/fix-' + run.id || target.channel)
    throw new Error('Missing delivery authorization');
  if (receipt && (receipt.mode !== 'live' || !isDeepStrictEqual(receipt.target, target) ||
      (receipt.stage !== 'push' && !receipt.mr.url.endsWith('/' + target.repository + '/-/merge_requests/' + receipt.mr.iid))))
    throw new Error('Invalid delivery receipt');
}

export function replayDelivery(db: Storage, checkEvidence: (item: InboxItem) => Promise<void>,
  transport: RecordedGitLab = recordedGitLab, owner?: () => string | undefined): NonNullable<RehearsalOptions['delivery']> {
  const client = gitlabClient(transport);
  return {
    async publish(run, work, tree, digest, signal, guard) {
      const check = () => {
        signal.throwIfAborted();
        guard?.();
        if (!db.access.repo(localProject.id) || !db.access.enabled('sentry') || !db.access.enabled('gitlab')) throw new Error('Source disabled');
      };
      signal.throwIfAborted();
      const proof = db.deliveries.approved(run.id);
      const { content, target } = proof;
      approvedWork(proof, work, tree.branch, digest);
      await checkEvidence(db.inbox.get(proof.itemId));
      check();
      const commit = await tree.commit(content.diff, check);
      check();
      const request = { runId: run.id, commit, target };
      const pushed = db.deliveries.once(run.id, digest, 'push', () => {
        client.push(request);
        return { mode: 'replay', stage: 'push', commit, target };
      });
      if (pushed.commit !== commit) throw new Error('Commit changed');
      const result = db.deliveries.once(run.id, digest, 'mr', () => ({
        ...pushed, stage: 'mr', mr: client.open({ ...request, issue: content.issue }),
      }));
      return 'Воспроизведено создание MR !' + result.mr.iid + ' в ' + target.repository;
    },
    draft(run, digest) {
      const proof = db.deliveries.approved(run.id);
      const identity = owner?.();
      if (owner && !identity) throw new Error('Missing draft owner');
      const result = db.deliveries.once(run.id, digest, 'draft', prior => {
        if (prior?.stage !== 'mr') throw new Error('MR required');
        return { ...prior, stage: 'draft', text: mattermostDraft(proof.content.draft, prior.mr) };
      }, identity);
      return 'Подготовлен черновик для #' + result.target.channel + '. Сообщение не отправлено.';
    },
  };
}
