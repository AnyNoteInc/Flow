import type Database from 'better-sqlite3';
import { externalToolName, internalTool, toolPolicy, toolRole, type InternalTool, type ToolPolicy, type ToolRole, type ToolSubject } from '@flow/shared';

export function toolPermissions(db: Database.Database) {
  function policy(role: ToolRole, tool: InternalTool): ToolPolicy | undefined {
    const result = db.prepare('SELECT policy FROM permissions WHERE scope=? AND target=?').pluck()
      .get(toolRole.parse(role), internalTool.parse(tool));
    return result === undefined ? undefined : toolPolicy.parse(result);
  }
  function audit(event: { subject?: Omit<ToolSubject, 'session' | 'account'>; name?: string; status: string }) {
    const { subject, name, status } = event;
    if (name !== undefined && !internalTool.safeParse(name).success) externalToolName.parse(name);
    db.prepare('INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,?,?,?)')
      .run(Date.now(), subject ? 'thread' : 'system', 'mcp.' + status, name ?? 'gateway',
        JSON.stringify([subject?.threadId, subject?.role, subject?.runId, subject?.workflowId]));
  }
  function set(role: ToolRole, name: InternalTool, value: ToolPolicy) {
    db.transaction(() => {
      db.prepare(`INSERT INTO permissions(scope,target,policy) VALUES(?,?,?)
        ON CONFLICT(scope,target) DO UPDATE SET policy=excluded.policy WHERE policy<>excluded.policy`)
        .run(toolRole.parse(role), internalTool.parse(name), toolPolicy.parse(value));
      db.prepare('INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,?,?,?)')
        .run(Date.now(), 'user', 'mcp.policy', name, JSON.stringify([role, value]));
    }).immediate();
  }
  return { policy, audit, set };
}
