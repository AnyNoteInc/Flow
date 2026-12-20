import type Database from 'better-sqlite3';
import { teamSettings, teamSettingsDefaults, type TeamSettings } from '@flow/shared';

export type TeamSettingsAction = 'team.enrolled' | 'team.mode' | 'team.forgotten' | 'team.relay';

/**
 * The deployment mode of this desktop (S5-09), in flow.db next to the other settings. Only the
 * reference to the device token is stored; the token itself is in the OS keychain (rule 8).
 */
export function teamSettingsStore(flow: Database.Database) {
  const read = flow.prepare<[], string>("SELECT value FROM settings WHERE name = 'team'").pluck();
  const write = flow.prepare<[string, number]>(`INSERT INTO settings (name, value, updated_at) VALUES ('team', ?, ?)
    ON CONFLICT (name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`);
  const audit = flow.prepare('INSERT INTO runtime.audit_log (ts, actor, action, target, fields) VALUES (?, ?, ?, ?, ?)');
  return {
    /** A damaged row falls back to Solo: team mode needs a valid enrolled device. */
    get(): TeamSettings {
      const raw = read.get();
      if (raw === undefined) return structuredClone(teamSettingsDefaults);
      try { return teamSettings.parse(JSON.parse(raw)); } catch { return structuredClone(teamSettingsDefaults); }
    },
    set(value: TeamSettings, action: TeamSettingsAction, now = Date.now()) {
      const next = teamSettings.parse(value);
      flow.transaction(() => {
        write.run(JSON.stringify(next), now);
        audit.run(now, 'user', action, 'team', JSON.stringify([next.mode, next.device ? 'enrolled' : 'none', ...(next.relayEvents ? ['relay'] : [])]));
      }).immediate();
      return next;
    },
  };
}
export type TeamSettingsStore = ReturnType<typeof teamSettingsStore>;
