import { localProject } from './access';
import { settingsDirectory, writeGroupExport } from '@flow/config';
import type { Storage } from '@flow/db';
import type { Redactor } from '@flow/logging';
import { sourceKind, internalTool, toolRole, type LoginItemState, type NoticeKind, type PreviewResult, type SettingsGroup, type SettingsValues,
  type SystemPreview, type SystemSettings } from '@flow/shared';
import type { Handlers } from './gateway';

type Toggle = 'notifications' | 'launchAtLogin' | 'tray';
type Switches = Required<Pick<SettingsValues, Toggle>>;
type Versions = Pick<SystemSettings, 'codex' | 'n8n' | 'node'>;

/** S6-04: what the general switches change outside the window. */
export interface SystemHooks {
  tray(on: boolean): void;
  login: { apply(on: boolean): LoginItemState; state(): LoginItemState };
}

export function systemPreferences(simulated: boolean, deliver: (kind: NoticeKind) => void, hooks?: SystemHooks) {
  let current: Switches = { notifications: true, launchAtLogin: false, tray: false };
  let applied: boolean | undefined;
  let login: LoginItemState = 'unavailable';
  function apply(settings: SettingsValues) {
    current = { notifications: settings.notifications ?? true, launchAtLogin: settings.launchAtLogin ?? false,
      tray: settings.tray ?? false };
    if (!hooks) return;
    hooks.tray(current.tray);
    if (applied === current.launchAtLogin) return;
    const first = applied === undefined;
    applied = current.launchAtLogin;
    // At start an item that is already off is left alone: removing a missing item is not a change.
    const present = ['enabled', 'approval'].includes(hooks.login.state());
    login = first && !current.launchAtLogin && !present ? hooks.login.state() : hooks.login.apply(current.launchAtLogin);
  }
  // The user may approve or remove the item in System Settings meanwhile.
  const loginState = () => hooks && login !== 'failed' ? hooks.login.state() : login;
  function notify(kind: NoticeKind) {
    if (current.notifications) deliver(kind);
    return current.notifications;
  }
  function preview(action: SystemPreview): PreviewResult {
    if (!simulated) throw new Error('No test adapter');
    switch (action) {
      case 'notification': return notify('example') ? 'notify' : 'none';
      case 'startup': return current.launchAtLogin ? 'start' : 'none';
      case 'close': return current.tray ? 'tray' : 'quit';
    }
  }
  return { simulated, apply, notify, preview, notifies: () => current.notifications,
    status: (versions: Versions): SystemSettings => ({ ...versions, simulated, ...current, loginItem: loginState() }) };
}

export function groupFields(db: Storage, group: SettingsGroup) {
  const values: Record<string, unknown> = { ...db.getSettings(group) };
  if (group === 'mcp' || group === 'permissions') {
    values.overrides = toolRole.options.flatMap(role => internalTool.options.flatMap(name => {
      const policy = db.permissions.policy(role, name);
      return policy === undefined ? [] : [{ name, role, policy }];
    }));
  }
  if (group === 'connectors') values.connections = sourceKind.options.map(db.access.source);
  if (group === 'repos') values.project = { id: localProject.id, enabled: db.access.repo(localProject.id), perimeter: true };
  if (group === 'computerUse') values.application = db.access.application() ? 'ask' : 'deny';
  if (group === 'permissions') values.domains = sourceKind.options.map(source => ({ source, enabled: db.access.domain(source) }));
  if (group === 'workflows') {
    // No rule text, messages, identifiers of private conversations or process inputs.
    values.rules = db.routing.list().map(({ workflowId, source, project, eventType, enabled, priority, windowMinutes, inbox }) =>
      ({ workflowId, source, project, eventType, enabled, priority, windowMinutes, inbox }));
    values.schedules = db.schedules.list().map(({ workflowId, enabled, trigger }) => ({ workflowId, enabled, ...trigger }));
  }
  if (group === 'agents') values.presets = db.getSettings('codex').presets;
  return values;
}

export function preferences(home: string, db: Storage, os: ReturnType<typeof systemPreferences>, versions: Versions,
  redactor: Redactor, open: (folder: string) => Promise<string>): Handlers {
  os.apply(db.getSettings('general'));
  return {
    'settings.system': () => os.status(versions),
    'settings.preview': os.preview,
    'settings.exportGroup': group => {
      const result = writeGroupExport(home, group, groupFields(db, group), text => redactor.containsSecret(text));
      db.trackSetting('settings.export', group);
      return result;
    },
    'config.openArea': async area => {
      const folder = settingsDirectory(home, area);
      if (await open(folder)) throw new Error('Directory unavailable');
      return null;
    },
  };
}
