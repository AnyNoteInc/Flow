import type { MessageRouting } from './message-routing';
import { recordedIssueMatches, recordedPaymentProject } from '@flow/integrations';
import type { Storage } from '@flow/db';
import type { RunQueue } from '@flow/engine';
import type { Redactor } from '@flow/logging';
import {
  commandContent, matchesEvent, paymentRuleFor, sameRevision, type CommandCard, type RouteAction, type RoutedEvent,
  type RouteRule, type RouteResult,
} from '@flow/shared';
import type { CommandReview } from './command-review';
import type { WorkflowDeployments } from './deployments';
import type { WorkflowCatalog } from './workflow-catalog';

export const paymentRule = paymentRuleFor(recordedPaymentProject);

interface Options {
  db: Storage;
  redactor: Redactor;
  commands: CommandReview;
  queue: Pick<RunQueue, 'enqueue'>;
  deploy: Pick<WorkflowDeployments, 'enqueue' | 'state'>;
  catalog: WorkflowCatalog;
  builtinReady(): boolean;
  notify(card: CommandCard): void;
  messages?: MessageRouting;
  observe?(id: string, event: RoutedEvent): void;
  /**
   * S6-17.3a: outside the test profile, issues come from the company's Sentry and are checked
   * against its connection. Without this the recorded issues and the payment rule apply.
   */
  issues?(event: RoutedEvent): boolean;
  /** S6-17.3e1: whether the built-in process has a company repository for this error. */
  builtinFits?(event: RoutedEvent): boolean;
}

export function eventRouting({ db, commands, redactor, queue, deploy, catalog, builtinReady, notify, observe, messages, issues, builtinFits }: Options) {
  const store = db.routing;
  if (!issues) store.save(paymentRule, true);
  function inScope(rule: RouteRule) {
    return !!issues || rule.workflowId !== paymentRule.workflowId || rule.project === paymentRule.project;
  }
  function knownSource(event: RoutedEvent, workflowId?: string) {
    return (issues ? issues(event) : recordedIssueMatches(event, workflowId)) && (!event.issue || event.externalId === event.issue.externalId);
  }

  function version(rule: RouteRule) {
    if (!inScope(rule)) return;
    if (rule.workflowId === 'sentry-fix') return null;
    try {
      const { applied, published, conflict } = catalog.get(rule.workflowId);
      if (!published || applied?.status !== 'active' || conflict || !sameRevision(applied, published)) return;
      const { trigger, project } = published.graph;
      if (rule.project !== project || trigger.kind !== 'event' ||
        trigger.event !== rule.eventType || trigger.source !== rule.source) return;
      return { revision: published.revision, digest: published.digest };
    } catch { return; }
  }
  function current(action: RouteAction, rights: string) {
    const { rule, event } = action;
    const binding = version(rule);
    return store.get(rule.id)?.revision === rule.revision && knownSource(event, rule.workflowId) && matchesEvent(rule, event) &&
      rights === db.publications.rights(rule.workflowId) && binding !== undefined && sameRevision(binding, action.version) &&
      (binding ? deploy.state(rule.workflowId) === 'ready' : builtinReady() && !!event.issue && (builtinFits?.(event) ?? true));
  }

  function start(action: RouteAction, rights: string) {
    if (!current(action, rights)) throw new Error('Changed route');
    const { rule, event, version } = action;
    const origin = { id: action.runId, sourceEventId: action.eventId, canStart: () => current(action, rights) };
    return version ? deploy.enqueue(rule.workflowId, version, event, rule.priority, origin) :
      queue.enqueue(rule.workflowId, event, rule.priority, undefined, origin);
  }
  commands.register('route', {
    available: ({ action, workflowId }) => action.kind === 'route' &&
      (action.version ? !['offline', 'applying'].includes(deploy.state(workflowId)) : builtinReady()),
    current: ({ action, rights }) => action.kind === 'route' && current(action, rights),
    applied: ({ action }) => action.kind === 'route' && db.runs.find(action.runId)?.workflowId === action.rule.workflowId,
    execute: ({ action, rights }) => {
      if (action.kind !== 'route') throw new Error('Invalid route');
      start(action, rights);
    },
  });
  function deliver(id?: string) {
    for (const { action, rights, delivered, cardId } of store.deliveries(id)) {
      if (delivered) continue;
      const { rule, runId, eventId } = action;
      const { workflowId } = rule;
      try {
        if (db.runs.find(runId)) { store.delivered(runId); continue; }
        if (action.version ? ['offline', 'applying'].includes(deploy.state(workflowId)) : !builtinReady()) continue;
        if (current(action, rights)) {
          if (rule.inbox === 'direct') start(action, rights);
          else notify(db.commands.create(commandContent.parse({
            requester: eventId, role: 'rule', tool: 'workflow_run', action, workflowId, rights,
            current: action.version ? db.graphs.applied(workflowId) : null,
            changes: ['Событие подходит под правило «' + rule.id + '». Запуск займёт слот. Внешние действия потребуют отдельного решения.'],
          }), cardId));
        }
        store.delivered(runId);
      } catch {
        // The persistent destination remains pending. An unavailable or full
        // consumer cannot hold up another destination or fail engine startup.
        continue;
      }
    }
  }
  function results(id: string) {
    const records: RouteResult[] = [];
    for (const { action, cardId, delivered } of store.deliveries(id)) {
      if (!delivered) continue;
      const { workflowId } = action.rule;
      if (db.runs.find(action.runId)?.workflowId === workflowId)
        records.push({ kind: 'run', runId: action.runId, workflowId });
      else if (action.rule.inbox === 'ask') {
        const card = db.commands.find(cardId);
        if (card && (card.status === 'pending' || card.status === 'applying')) records.push({ kind: 'card', cardId, workflowId });
      }
    }
    return records;
  }
  function validate(event: RoutedEvent) {
    if (!knownSource(event) || redactor.containsSecret(JSON.stringify(event))) throw new Error('Unsafe event');
    // Filtering an abbreviated or masked title could bypass a stricter inbox rule.
    if (redactor.text(event.title, 320) !== event.title) throw new Error('Unsafe routing title');
  }
  function accept(event: RoutedEvent) {
    validate(event);
    const { id } = store.accept(event, version);
    try { observePending(id); }
    finally { deliver(id); }
    return id;
  }

  function observePending(id?: string) {
    if (!observe) return;
    for (const item of store.observations(id)) {
      if (knownSource(item.event)) observe(item.id, item.event);
      store.observed(item.id);
    }
  }
  return {
    list: store.list,
    save(rule: RouteRule) {
      if (!inScope(rule) || redactor.containsSecret(JSON.stringify(rule)) || (rule.enabled && version(rule) === undefined))
        throw new Error('Unavailable route');
      return store.save(rule);
    },
    accept, validate, results, messages, flush: () => { deliver(); messages?.flush(); },
    route: (event: RoutedEvent) => results(accept(event)),

    recover() {
      messages?.flush();
      observePending();
      deliver();
      commands.recover('route');
    },
  };
}
