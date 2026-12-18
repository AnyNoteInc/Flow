import { sentryCursor, type SourceExample, type SourceKind, type SourcePage } from '@flow/shared';

// The recording adapter has no unsolicited updates between baseline reads.
// Only a requested scenario may produce a new trigger. A live adapter would
// instead authenticate the source and its upstream cursor (open-question-7).
export function matchesRecording(request: { source: SourceKind; after: string | null; example?: SourceExample }, page: SourcePage) {
  const { source, after, example } = request;
  if (page.source !== source || !sentryCursor.safeParse(page.next).success || page.more) return false;
  const revision = after === null ? 241 : Number(after.split(':')[1]) + Number(!!example);
  if (page.next !== 'sample:' + revision) return false;
  const { issues, changes } = page;
  if (!example && after) return !issues.length && !changes.length;
  if (source === 'sentry' && (!example || example.action === 'created')) {
    const issue = issues[0];
    return !changes.length && issues.length === 1 && issue?.id === String(revision) && issue.shortId === 'PAY-' + revision &&
      issue.project.slug === 'billing' && issue.level === 'error' && issue.status === 'unresolved';
  }
  if (issues.length || changes.some(item => item.project !== 'billing' || item.revision !== revision ||
      !!item.baseline !== (after === null))) return false;
  if (!example) {
    if (changes.some(row => row.actor !== 'ivan')) return false;
    const [one, two, three] = changes;
    if (source === 'jira') return changes.length === 3 &&
      one?.object === 'PAY-241' && one.payload.kind === 'issue.status' && one.payload.status === 'Open' &&
      two?.object === 'PAY-241' && two.payload.kind === 'issue.comment' && two.payload.id === 'previous' &&
      three?.object === 'billing-open' && three.payload.kind === 'jql.added' && three.payload.issue === 'PAY-241';
    return source === 'gitlab' && changes.length === 2 && one?.object === 'mr-17' &&
      one.payload.kind === 'mr.comment' && one.payload.id === 'previous' &&
      two?.object === 'mr-17' && two.payload.kind === 'pipeline.status' && two.payload.status === 'success';
  }
  const item = changes[0];
  if (!item || changes.length !== 1 || !after || example.source !== source) return false;
  const data = item.payload;
  if (example.source === 'sentry') return item.actor === 'sentry' && item.object === '241' &&
    data.kind === 'issue.' + example.action;
  if (item.actor !== (example.action === 'ownComment' ? 'self' : 'ivan')) return false;
  if (example.source === 'gitlab') {
    if (item.object !== 'mr-17') return false;
    switch (example.action) {
      case 'reply': case 'ownComment': return data.kind === 'mr.comment' && data.id === 'note-' + revision;
      case 'approved': case 'merged': return data.kind === 'mr.review' && data.status === example.action;
      case 'failed': case 'passed': return data.kind === 'pipeline.status' && data.status === (example.action === 'failed' ? 'failed' : 'success');
    }
  }
  if (example.action === 'jql') return item.object === 'billing-open' && data.kind === 'jql.added' && data.issue === 'PAY-' + revision;
  if (item.object !== 'PAY-241') return false;
  switch (example.action) {
    case 'comment': case 'ownComment': return data.kind === 'issue.comment' && data.id === 'note-' + revision;
    case 'done': case 'reopen': return data.kind === 'issue.status' && data.status === (example.action === 'done' ? 'Done' : 'Open');
    case 'field': return data.kind === 'issue.field' && data.field === 'priority' && data.value === 'High';
    case 'assign': return data.kind === 'issue.assignee' && data.assignee === 'ivan';
  }
}
