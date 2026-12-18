import { isDeepStrictEqual } from 'node:util';
import { gitlabClient, mattermostDraft, recordedGitLab, type RecordedGitLab } from '@flow/integrations';
import type { Storage } from '@flow/db';
import type { RehearsalOptions } from '@flow/engine';
import type { InboxItem } from '@flow/shared';

export function replayDelivery(db: Storage, checkEvidence: (item: InboxItem) => Promise<void>,
  transport: RecordedGitLab = recordedGitLab): NonNullable<RehearsalOptions['delivery']> {
  const client = gitlabClient(transport);
  return {
    async publish(run, work, tree, digest, signal) {
      signal.throwIfAborted();
      const proof = db.deliveries.approved(run.id);
      const { content, target } = proof;
      if (proof.digest !== digest || content.diff !== work.diff || content.round !== work.round ||
          content.report !== work.report || content.review !== work.review ||
          !isDeepStrictEqual(content.verification, work.verification) || !isDeepStrictEqual(content.tests, work.tests) ||
          work.branch !== tree.branch || target.branch !== tree.branch) throw new Error('Reviewed changes differ');
      await checkEvidence(db.inbox.get(proof.itemId));
      signal.throwIfAborted();
      if (!db.access.enabled('gitlab')) throw new Error('Source disabled');
      const commit = await tree.commit(content.diff);
      signal.throwIfAborted();
      if (!db.access.enabled('gitlab')) throw new Error('Source disabled');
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
      const result = db.deliveries.once(run.id, digest, 'draft', prior => {
        if (prior?.stage !== 'mr') throw new Error('MR required');
        return { ...prior, stage: 'draft', text: mattermostDraft(proof.content.draft, prior.mr) };
      });
      return 'Подготовлен черновик для #' + result.target.channel + '. Сообщение не отправлено.';
    },
  };
}
