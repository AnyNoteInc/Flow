import { localProject } from './access';
import { settingsDirectory, writeGroupExport } from '@flow/config';
import type { Storage } from '@flow/db';
import type { Redactor } from '@flow/logging';
import { sourceKind, internalTool, toolRole, type NoticeKind, type PreviewResult, type SettingsGroup, type SettingsValues,
  type SystemPreview, type SystemSettings } from '@flow/shared';
import type { Handlers } from './gateway';

type Toggle = 'notifications' | 'launchAtLogin' | 'tray';
type Switches = Required<Pick<SettingsValues, Toggle>>;
type Versions = Pick<SystemSettings, 'codex' | 'n8n' | 'node'>;

export function systemPreferences(simulated: boolean, deliver: (kind: NoticeKind) => void) {
  let current: Switches = { notifications: true, launchAtLogin: false, tray: false };
  function apply(settings: SettingsValues) {
    current = { notifications: settings.notifications ?? true, launchAtLogin: settings.launchAtLogin ?? false,
      tray: settings.tray ?? false };
  }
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
  return { simulated, apply, notify, preview, status: (versions: Versions) => ({ ...versions, simulated, ...current }) };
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
