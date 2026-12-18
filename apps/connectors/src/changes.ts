import { sourcePage, type ConnectorRequest, type ChangePayload, type SourceChange } from '@flow/shared';
import { recordedSentry } from './recordings.js';

// TODO(open-question-5, open-question-7): only local recordings have a source
// identity here. The caller can select an example, never a URL, query or body.
export function recordedChanges() {
  const read = recordedSentry();
  return async ({ after, source, example }: ConnectorRequest) => {
    if (example && (source !== example.source || !after)) throw new Error('Read baseline first');
    if (source === 'sentry' && (!example || example.action === 'created'))
      return sourcePage.parse({ source, ...await read(after, !!example) });
    const revision = after ? Number(after.split(':')[1]) + Number(!!example) : 241;
    const changes: SourceChange[] = [];
    function emit(object: string, payload: ChangePayload, actor = 'ivan') {
      const at = new Date(Date.UTC(2026, 11, 18, 8, 40) + revision * 1000).toISOString();
      changes.push({ object, payload, actor, project: 'billing', at, revision, baseline: !after });
    }
    if (!after) {
      if (source === 'jira') {
        emit('PAY-241', { kind: 'issue.status', status: 'Open' });
        emit('PAY-241', { kind: 'issue.comment', id: 'previous', text: 'Задача зарегистрирована.' });
        emit('billing-open', { kind: 'jql.added', issue: 'PAY-241' });
      } else {
        emit('mr-17', { kind: 'mr.comment', id: 'previous', text: 'Проверьте кэш перед слиянием.' });
        emit('mr-17', { kind: 'pipeline.status', status: 'success' });
      }
    } else if (example?.source === 'jira') {
      switch (example.action) {
        case 'reopen': case 'done': emit('PAY-241', { kind: 'issue.status', status: example.action === 'done' ? 'Done' : 'Open' }); break;
        case 'assign': emit('PAY-241', { kind: 'issue.assignee', assignee: 'ivan' }); break;
        case 'field': emit('PAY-241', { kind: 'issue.field', field: 'priority', value: 'High' }); break;
        case 'comment': case 'ownComment':
          emit('PAY-241', { kind: 'issue.comment', id: 'note-' + revision, text: 'Проверка исправления завершена.' },
            example.action === 'ownComment' ? 'self' : 'ivan');
          break;
        case 'jql': emit('billing-open', { kind: 'jql.added', issue: 'PAY-' + revision }); break;
      }
    } else if (example?.source === 'gitlab') {
      switch (example.action) {
        case 'reply': case 'ownComment':
          emit('mr-17', { kind: 'mr.comment', id: 'note-' + revision, text: 'Кэш сброшен. Повторная проверка прошла.' },
            example.action === 'ownComment' ? 'self' : 'ivan');
          break;
        case 'approved': case 'merged': emit('mr-17', { kind: 'mr.review', status: example.action }); break;
        case 'failed': case 'passed': emit('mr-17', { kind: 'pipeline.status', status: example.action === 'failed' ? 'failed' : 'success' }); break;
      }
    } else if (example?.source === 'sentry') {
      if (example.action === 'regression') emit('241', { kind: 'issue.regression' }, 'sentry');
      if (example.action === 'frequency') emit('241', { kind: 'issue.frequency', previous: 2, current: 18 }, 'sentry');
    }
    return sourcePage.parse({ source, changes, next: 'sample:' + revision, more: false });
  };
}
