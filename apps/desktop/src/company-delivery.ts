import { isDeepStrictEqual } from 'node:util';
import type { Storage } from '@flow/db';
import { CompanyRepoError, type RehearsalOptions } from '@flow/engine';
import type { Redactor, SessionLogger } from '@flow/logging';
import { inertText, type Delivery, type DeliveryTarget, type InboxItem, type RunSummary } from '@flow/shared';
import { FixUnavailable, type CompanyFix } from './company-fix';
import { WriteRefused, type CompanySources } from './company-sources';
import { approvedWork } from './delivery';

interface Options {
  db: Storage;
  fix: Pick<CompanyFix, 'target'>;
  gitlab: CompanySources['gitlab'];
  owner: () => string | undefined;
  checkEvidence: (item: InboxItem) => Promise<void>;
  redactor: Pick<Redactor, 'containsSecret'>;
  logs: Pick<SessionLogger, 'log'>;
}

/** What stays true of a company delivery after its connection or repository settings change. */
export function authorizeCompanyDelivery(run: RunSummary, target: DeliveryTarget, receipt?: Delivery) {
  if (run.workflowId !== 'sentry-fix' || !run.event.issue || target.branch !== 'flow/fix-' + run.id || target.channel)
    throw new Error('Missing delivery authorization');
  if (receipt && (receipt.mode !== 'live' || !isDeepStrictEqual(receipt.target, target) ||
      (receipt.stage !== 'push' && !receipt.mr.url.endsWith('/' + target.repository + '/-/merge_requests/' + receipt.mr.iid))))
    throw new Error('Invalid delivery receipt');
}

const reasons: Record<string, string> = {
  address: 'GitLab не нашёл проект. Проверьте адрес и проекты в подключении GitLab.',
  certificate: 'Сертификат GitLab не прошёл проверку. Проверьте центр сертификации в подключении.',
  credentials: 'GitLab не принял токен. Обновите токен в подключении.',
  permissions: 'Токену GitLab не хватает прав на запись. Нужны роль Developer и область api.',
  unreachable: 'GitLab не отвечает.',
  incompatible: 'GitLab ответил не так, как ожидалось, или отказал правилами проекта.',
  conflict: 'В GitLab уже есть ветка с таким именем, и её создал не этот прогон.',
  diff: 'Файлы в GitLab отличаются от одобренных.',
  git: 'Не удалось сверить ветку в GitLab с одобренным изменением.',
  gitlab: 'GitLab отключён в источниках или подключение изменилось после одобрения.',
};

/** Refusals of the first request, after which GitLab holds nothing of this run. */
const untouched = new Set(['address', 'certificate', 'credentials', 'conflict']);

// S6-17.4: an approved change of «Разбор ошибок» goes to the company GitLab. Every write follows the
// Inbox approval of exactly this change; receipts are recorded after GitLab confirmed the write.
export function companyDelivery({ db, fix, gitlab, owner, checkEvidence, redactor, logs }: Options): NonNullable<RehearsalOptions['delivery']> {
  return {
    async publish(run, work, tree, digest, signal, guard) {
      const proof = db.deliveries.approved(run.id);
      const { content, target } = proof;
      approvedWork(proof, work, tree.branch, digest);
      const check = () => {
        signal.throwIfAborted();
        guard?.();
        if (!db.access.enabled('gitlab') || !isDeepStrictEqual(fix.target(run), target)) throw new FixUnavailable('gitlab');
      };
      const log = (level: 'info' | 'warn', event: string, message: string) => logs.log(level, event, message,
        { source: 'connectors', run: run.id, data: { project: target.repository, branch: target.branch } });
      let sent = false, opened: number | undefined;
      try {
        await checkEvidence(db.inbox.get(proof.itemId));
        check();
        log('info', 'delivery.started', 'Одобренное изменение уходит в GitLab');
        const made = await tree.commit(content.diff, () => { check(); sent = true; }, run.id + ':' + digest.slice(0, 40));
        check();
        const pushed = db.deliveries.once(run.id, digest, 'push', () => ({ mode: 'live', stage: 'push', commit: made, target }));
        if (pushed.commit !== made) throw new Error('Commit changed');
        const issue = run.event.issue!;
        const title = ('Исправление ' + issue.shortId + ': ' + inertText(run.event.title, 180)).trim();
        const description = [
          'Ошибка: ' + issue.link,
          '**Что сделано.** ' + inertText(content.report, 500),
          '**Ревью.** ' + inertText(content.review, 500),
          '**Проверки.**\n' + [...content.tests, content.verification.message].map(line => '- ' + inertText(line, 240)).join('\n'),
          'Изменение подготовил «Поток». Человек одобрил его перед отправкой.',
        ].join('\n\n');
        if (redactor.containsSecret(title) || redactor.containsSecret(description)) throw new Error('Unsafe description');
        const access = gitlab();
        if (!access) throw new FixUnavailable('gitlab');
        const mr = await access.mergeRequest({ project: target.repository, branch: target.branch, base: target.base, sha: made, title, description }, signal);
        opened = mr.iid;
        const result = db.deliveries.once(run.id, digest, 'mr', () => ({ ...pushed, stage: 'mr', mr }));
        log('info', 'delivery.opened', 'Создан MR !' + result.mr.iid);
        return 'Создан MR !' + result.mr.iid + ' в ' + target.repository;
      } catch (error) {
        const reason = error instanceof WriteRefused || error instanceof FixUnavailable || error instanceof CompanyRepoError ? error.reason : '';
        const left = opened ? ' В GitLab остался MR !' + opened + '.' :
          sent && !untouched.has(reason) ? ' В GitLab могла остаться ветка ' + target.branch + '.' : '';
        log('warn', signal.aborted ? 'delivery.stopped' : 'delivery.failed',
          (signal.aborted ? 'Прогон остановлен во время отправки изменения.' : 'Не удалось отправить изменение. ' + (reasons[reason] ?? 'Причина не определена.')) + left);
        throw error;
      }
    },
    draft(run, digest) {
      const proof = db.deliveries.approved(run.id);
      const identity = owner();
      if (!identity) throw new Error('Missing draft owner');
      db.deliveries.once(run.id, digest, 'draft', prior => {
        if (prior?.stage !== 'mr') throw new Error('MR required');
        return { ...prior, stage: 'draft', text: proof.content.draft + '\n\n' + prior.mr.url };
      }, identity);
      return 'Подготовлен черновик ответа. Сообщение не отправлено.';
    },
  };
}
