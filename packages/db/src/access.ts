import type Database from 'better-sqlite3';
import {
  accessEdit, projectName, sourceKind, sourcePreference, type AccessEdit, type SourceKind, type SourcePreference,
} from '@flow/shared';
import type { toolPermissions } from './permissions.js';

type Project = { id: string; branch: string; remote: string };
export function accessStore(db: Database.Database, tools: ReturnType<typeof toolPermissions>) {
  function epoch() {
    return db.prepare('SELECT epoch FROM access_revision WHERE id=1').pluck().get() as number;
  }
  function source(id: SourceKind): SourcePreference {
    sourceKind.parse(id);
    const row = db.prepare('SELECT minutes,enabled,secret_ref FROM connectors WHERE id=? AND kind=?')
      .get(id, id) as { minutes: number; enabled: number; secret_ref: string | null } | undefined;
    return sourcePreference.parse({ source: id, minutes: row?.minutes ?? 1, enabled: row?.enabled !== 0,
      useReference: !!row?.secret_ref });
  }
  function permitted(scope: string, target: string) {
    const setting = db.prepare('SELECT policy FROM permissions WHERE scope=? AND target=?').pluck().get(scope, target);
    return setting === undefined || setting === (scope === 'application' ? 'ask' : 'allow');
  }
  function domain(id: SourceKind) { return permitted('domain', sourceKind.parse(id)); }
  function enabled(id: SourceKind) { return domain(id) && source(id).enabled; }
  function application() { return permitted('application', 'browser'); }
  function repo(id: string) {
    return db.prepare('SELECT enabled FROM repos WHERE id=?').pluck().get(projectName.parse(id)) !== 0;
  }
  function change(raw: AccessEdit, project: Project) {
    const item = accessEdit.parse(raw);
    db.transaction(() => {
      if (epoch() !== item.epoch) throw new Error('Stale access settings');
      if (item.kind === 'tool') {
        tools.set(item.role, item.name, item.policy);
        return;
      }
      let target: string;
      if (item.kind === 'source') {
        const { source, enabled, minutes, useReference } = item.connection;
        target = source;
        const saved = db.prepare(`INSERT INTO connectors(id,kind,enabled,minutes,secret_ref) VALUES(?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,minutes=excluded.minutes,secret_ref=excluded.secret_ref
          WHERE kind=excluded.kind`).run(source, source, Number(enabled), minutes, useReference ? '${secret:' + source + '}' : null);
        if (!saved.changes) throw new Error('Different source');
      } else if (item.kind === 'repo') {
        target = projectName.parse(project.id);
        const saved = db.prepare(`INSERT INTO repos(id,remote,default_branch,perimeter,enabled) VALUES(?,?,?,1,?)
          ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled WHERE remote=excluded.remote AND perimeter=1`)
          .run(target, project.remote, project.branch, Number(item.enabled));
        if (!saved.changes) throw new Error('Different project');
      } else {
        target = item.kind === 'domain' ? item.source : 'browser';
        const policy = !item.enabled ? 'deny' : item.kind === 'domain' ? 'allow' : 'ask';
        db.prepare(`INSERT INTO permissions(scope,target,policy) VALUES(?,?,?)
          ON CONFLICT(scope,target) DO UPDATE SET policy=excluded.policy`).run(item.kind, target, policy);
      }
      db.prepare('INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,?,?,?)')
        .run(Date.now(), 'user', 'access.' + item.kind, target, JSON.stringify(item.kind === 'source' ?
          [item.connection.enabled, item.connection.minutes, item.connection.useReference] : [item.enabled]));
    }).immediate();
  }
  return { epoch, domain, source, enabled, application, repo, change };
}
