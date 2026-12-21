import type { Storage } from '@flow/db';
import type { Redactor, SessionLogger } from '@flow/logging';
import { jiraIssueKey, jiraProjectOf, type CommentFailure, type IssueComment, type RunSummary } from '@flow/shared';
import { WriteRefused, type CompanySources } from './company-sources';
import type { Handlers } from './gateway';

interface Options {
  db: Storage;
  account: { owner: (generation?: number) => string | undefined };
  jira: CompanySources['jira'];
  redactor: Pick<Redactor, 'containsSecret'>;
  logs: Pick<SessionLogger, 'log'>;
  changed: () => void;
}

// S6-17.4b: comments for the company Jira. A process or the person proposes a text; it is posted
// only after the person approved exactly this text for exactly this issue in the Inbox.
export function issueComments({ db, account, jira, redactor, logs, changed }: Options) {
  const store = db.issueComments;
  store.recover();
  function user(generation: number) {
    const owner = account.owner(generation);
    if (!owner) throw new Error('No active session');
    return owner;
  }
  /** Only an issue of a project the saved connection names, and never a text with a secret. */
  function check(issue: string, body: string) {
    const project = jiraProjectOf(issue);
    if (!project || !jira()?.connection.projects.some(key => key.toLowerCase() === project)) throw new Error('Unavailable issue');
    if (redactor.containsSecret(body)) throw new Error('Unsafe comment');
  }
  async function send(owner: string, card: IssueComment) {
    let result: { comment: string } | { reason: CommentFailure };
    try {
      const access = jira();
      if (!access) throw new WriteRefused('address');
      result = { comment: await access.comment({ issue: card.issue, body: card.comment, digest: card.digest,
        // The key names the text too: after an edit the first attempt must not pass for the new one.
        key: card.id + ':' + card.digest.slice(0, 40) }) };
    } catch (error) { result = { reason: error instanceof WriteRefused ? error.reason : 'incompatible' }; }
    store.finish(owner, card.id, result);
    const sent = 'comment' in result;
    logs.log(sent ? 'info' : 'warn', sent ? 'comment.sent' : 'comment.failed',
      sent ? 'Комментарий добавлен в ' + card.issue : 'Не удалось добавить комментарий в ' + card.issue,
      { source: 'connectors', run: card.runId, data: { issue: card.issue, ...('reason' in result && { reason: result.reason }) } });
    changed();
  }
  const handlers = {
    'inbox.comments': ({ generation }) => store.list(user(generation)),
    'inbox.proposeComment': ({ generation, runId, issue }) => {
      const owner = user(generation), result = db.deliveries.read(runId, owner);
      if (result?.stage !== 'draft') throw new Error('No merge request');
      check(issue, result.text);
      const card = store.propose(owner, runId, 'user', issue, result.text);
      changed();
      return card;
    },
    'inbox.decideComment': input => {
      const owner = user(input.generation);
      let card: IssueComment;
      if (input.decision === 'edit') {
        check(input.issue, input.comment);
        card = store.edit(owner, input, input.issue, input.comment);
      } else if (input.decision === 'reject') card = store.reject(owner, input);
      else {
        const current = store.get(owner, input.id);
        check(current.issue, current.comment);
        card = store.approve(owner, input);
        // Closing the app ends the storage first; the next start marks the comment as interrupted.
        void send(owner, card).catch(() => undefined);
      }
      changed();
      return card;
    },
  } satisfies Handlers;
  return {
    handlers,
    /** The draft step of a process with the channel «jira». */
    propose(run: RunSummary, body: string) {
      const owner = account.owner(), issue = jiraIssueKey.safeParse(run.event.externalId);
      if (run.event.source !== 'jira' || !owner || !issue.success) return undefined;
      check(issue.data, body);
      const card = store.propose(owner, run.id, 'process', issue.data, body);
      changed();
      return card.issue;
    },
  };
}
export type IssueComments = ReturnType<typeof issueComments>;
