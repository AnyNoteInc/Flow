import { transferFile } from '@flow/config';
import type { Storage } from '@flow/db';
import type { Redactor } from '@flow/logging';
import { internalTool, policyKey, portableSettings, projectForTransfer, sourceKind, toolRole, type PortableSettings } from '@flow/shared';
import { localProject } from './access';
import { validTarget } from './repositories';
import type { ExternalTools } from './tool-access';
import type { Handlers } from './gateway';

interface Options {
  home: string;
  db: Storage;
  account: { owner(expected?: number): string | undefined; sessionId(): string | undefined };
  redactor: Redactor;
  external?: Pick<ExternalTools, 'policies'>;
}
const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export function paymentProject(enabled: boolean) {
  return projectForTransfer({ id: localProject.id, remote: localProject.remote, defaultBranch: localProject.branch,
    source: 'local', enabled, perimeter: true, setup: '', test: '', agents: ['developer', 'reviewer'],
    workflows: ['sentry-fix'], links: { sentryProject: 'billing' } });
}

export function portableSnapshot(db: Storage, owner: string, external?: Options['external']): PortableSettings {
  const { logLevel, logRetentionDays, runRetentionDays } = db.getSettings('data');
  const projects = db.repos.list().map(item => {
    if (!validTarget(item) || item.id === localProject.id) throw new Error('Unsupported training repository');
    return [item.id, projectForTransfer(item)] as const;
  });
  const tools = toolRole.options.flatMap(role => internalTool.options.flatMap(name => {
    const policy = db.permissions.policy(role, name);
    return policy ? [{ role, name, policy }] : [];
  }));
  const connections = Object.fromEntries(sourceKind.options.map(source => {
    const { enabled, minutes, useReference } = db.access.source(source);
    return [source, { enabled, minutes, permitted: db.access.domain(source),
      ...(useReference && { reference: '${secret:' + source + '}' }) }];
  }));
  const preferences = db.memory(owner);
  if (!preferences.bound()) throw new Error('Unknown settings owner');
  return portableSettings.parse({
    format: 1, general: db.getSettings('general'), codex: db.getSettings('codex'), watches: db.getSettings('watches'),
    data: { logLevel, logRetentionDays, runRetentionDays }, updates: db.getSettings('updates'),
    memory: db.getSettings('memory'), processes: { ...preferences.settings(), automatic: preferences.settings().automatic.sort() },
    repos: { [localProject.id]: paymentProject(db.access.repo(localProject.id)), ...Object.fromEntries(projects) },
    connections, permissions: {
      browser: db.access.application() ? 'ask' : 'deny', tools,
      external: (external?.policies(owner) ?? []).sort((a, b) => order(policyKey(a), policyKey(b))),
    },
    rules: db.routing.list().map(({ id, source, eventType, project, state, minimum, priority, windowMinutes, workflowId, inbox, enabled, contains }) =>
      ({ id, source, eventType, project, ...(state && { state }), ...(minimum && { minimum }), priority, windowMinutes,
        workflowId, inbox, enabled: !contains && enabled, requires_filter: !!contains })),
    schedules: db.schedules.list().map(({ workflowId, enabled, trigger }) => ({ workflowId, enabled, trigger }))
      .sort((a, b) => order(a.workflowId, b.workflowId)),
  });
}

export function settingsTransfer({ home, db, account, external, redactor }: Options) {
  const file = transferFile(home, redactor.containsSecret);
  function user() {
    const owner = account.owner();
    if (!owner || !account.sessionId() || db.runs.mode !== 'replay') throw new Error('Training account required');
    return owner;
  }
  const handlers: Handlers = {
    'settings.export': () => {
      const value = portableSnapshot(db, user(), external);
      return file.write(value, () => db.trackSetting('settings.export.prepared', 'all'));
    },
  };
  return { handlers };
}
