import { createHash } from 'node:crypto';
import {
  connectorCursor, routedEvent, sourceChange, sourcePage, sourceExample, type RoutedEvent,
  type SourceChange, type SourceKind, type SourceExample, type ChangePayload,
} from '@flow/shared';
import { normalizeIssue } from './sentry.js';
import { batches, type BatchOptions } from './batches.js';

const sources: Record<ChangePayload['kind'], SourceKind> = {
  'issue.status': 'jira', 'issue.assignee': 'jira', 'issue.field': 'jira', 'issue.comment': 'jira', 'jql.added': 'jira',
  'mr.comment': 'gitlab', 'mr.review': 'gitlab', 'pipeline.status': 'gitlab',
  'issue.regression': 'sentry', 'issue.frequency': 'sentry',
};
function describe(data: ChangePayload) {
  switch (data.kind) {
    case 'issue.status': return { state: data.status, title: 'Статус задачи · ' + data.status };
    case 'issue.assignee': return { state: data.assignee, title: 'Исполнитель · ' + data.assignee };
    case 'issue.field': return { state: data.value, title: data.field + ' · ' + data.value };
    case 'issue.comment': case 'mr.comment': return { title: data.text };
    case 'jql.added': return { state: data.issue, title: 'В результатах запроса появилась задача ' + data.issue };
    case 'mr.review': return { state: data.status, title: 'Статус MR · ' + data.status };
    case 'pipeline.status': return { state: data.status, title: 'Сборка · ' + data.status };
    case 'issue.regression': return { state: 'unresolved', title: 'Ошибка повторилась после исправления' };
    case 'issue.frequency': return { state: 'rising', title: `Частота выросла с ${data.previous} до ${data.current} событий в час` };
  }
}

export function normalizeChange(source: SourceKind, input: SourceChange): RoutedEvent {
  const { actor, revision, project, object, payload, at, baseline } = sourceChange.parse(input);
  if (sources[payload.kind] !== source) throw new Error('Wrong source');
  const fingerprint = createHash('sha256').update(JSON.stringify([source, project, object, payload, actor])).digest('hex');
  return routedEvent.parse({
    source, project, externalId: object, eventType: payload.kind, time: at, ...describe(payload),
    key: revision + ':' + fingerprint, fingerprint,
    change: { actor, revision, baseline,
      ...('id' in payload && { commentId: payload.id }),
      ...('field' in payload && { field: payload.field }),
      ...(payload.kind === 'issue.frequency' && { previous: payload.previous, current: payload.current }),
    },
  });
}
export function sourcePoller(options: BatchOptions & {
  source: SourceKind;
  read: (source: SourceKind, after: string | null, example?: SourceExample) => Promise<unknown>;
}) {
  const { source } = options;
  return batches<SourceExample>(options, async (after, example) => {
    if (example && sourceExample.parse(example).source !== source) throw new Error('Other source');
    const page = sourcePage.parse(await options.read(source, connectorCursor.nullable().parse(after), example));
    if (page.source !== source) throw new Error('Unrelated page');
    return { next: page.next, more: page.more, events: [
      ...page.issues.map(issue => normalizeIssue(issue, page.links?.[issue.id])), ...page.changes.map(item => normalizeChange(source, item)),
    ] };
  });
}
