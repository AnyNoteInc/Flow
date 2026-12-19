import { isDeepStrictEqual } from 'node:util';
import { mrDestination } from '@flow/integrations';
import type { Storage } from '@flow/db';
import type { Redactor } from '@flow/logging';
import { commPost, type CommDetail, type CommCandidate } from '@flow/shared';
import { localProject } from './access';

export function mrResponses(db: Storage, redactor: Redactor) {
  const available = () => db.access.repo(localProject.id) && db.access.enabled('sentry') && db.access.enabled('gitlab');
  function proof(owner: string, run: string) {
    if (!available() || db.deliveries.draftOwner(run) !== owner) throw new Error('Draft not available');
    const record = db.deliveries.read(run,owner);
    const source = db.runs.get(run);
    if (record?.stage !== 'draft' || source.status !== 'completed' || record.target.channel !== 'pay-dev' ||
        record.mr.url !== 'https://gitlab.invalid/demo/billing/-/merge_requests/' + record.mr.iid ||
        redactor.containsSecret(record.text)) throw new Error('Unconfirmed delivery');
    return record;
  }
  function candidates(owner: string) {
    if (!available()) return [];
    const store = db.comms(owner);
    const result: CommCandidate[] = [];
    for (const {runId} of db.deliveries.drafts(owner)) {
      if (db.deliveries.draftOwner(runId) !== owner || db.runs.get(runId).status !== 'completed') continue;
      const existing = store.origin(runId,'mr');
      if (existing && (existing.target.channel !== 'mattermost' || !store.access(existing.target).enabled)) continue;
      result.push({ runId, conversation: existing && existing.target.channel === 'mattermost' ?
        { id: existing.id, status: existing.status, sender: existing.target.sender } : undefined });
    }
    return result;
  }
  function compose(owner: string, runId: string, sender: 'user' | 'bot') {
    const draft = proof(owner,runId);
    const target = mrDestination(runId,sender);
    const text = sender === 'bot' ? 'Подготовлен учебный MR !' + draft.mr.iid + '.\n\n' + draft.mr.url : draft.text;
    const request = commPost.parse({ target, externalId: target.root, revision: 1, at: Date.now(), actor: 'sentry-fix',
      author: 'Процесс исправления ошибки', kind: 'service', self: false, subject: 'MR !' + draft.mr.iid + ' · ' + draft.mr.title,
      text: 'Изменения одобрены. Сообщите о результате в #' + draft.target.channel + '.' });
    return db.comms(owner).propose(runId,'mr',request,text).id;
  }
  function valid(owner: string, item: CommDetail, text?: string) {
    const { target, runId } = item;
    if (target.channel !== 'mattermost' || !target.root.startsWith('mr-')) return true;
    if (!runId || !text || !isDeepStrictEqual(target,mrDestination(runId, target.sender))) return false;
    const record = proof(owner,runId);
    if (db.comms(owner).origin(runId,'mr')?.id !== item.id) return false;
    const urls = text.match(/\S+:\/\/\S+/g);
    return urls?.length === 1 && urls[0] === record.mr.url;
  }
  return { candidates, compose, valid };
}
