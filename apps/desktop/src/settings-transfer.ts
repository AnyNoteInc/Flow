import { communicationDirectory } from '@flow/integrations';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { planImport, type ImportEnvironment } from './import-plan';
import { backupSeal } from './maintenance';
import { serializeSettings, transferFile } from '@flow/config';
import type { Storage } from '@flow/db';
import type { Redactor } from '@flow/logging';
import { importPreview, transferName, transferRefusal, type TransferRefusal, type ImportGroup, type ImportChoice, type ImportPreview, type ImportReport, internalTool, policyKey, portableSettings, projectForTransfer, sourceKind, toolRole, type PortableSettings } from '@flow/shared';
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
  runtime?: {
    active(): boolean;
    environment(owner: string): ImportEnvironment;
    /** `windows`: what the person has to see before agreeing, one text for each window of the system. */
    confirm(preview: ImportPreview, windows: string[]): Promise<boolean>;
    exclusive<T>(work: () => Promise<T>): Promise<T>;
    prepare(value: PortableSettings, groups: ImportGroup[], commit: () => void): Promise<void>;
    notify(groups: ImportGroup[], ruleIds: string[]): void;
  };
}
const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export function paymentProject(enabled: boolean) {
  return projectForTransfer({ id: localProject.id, remote: localProject.remote, defaultBranch: localProject.branch,
    source: 'local', enabled, perimeter: true, setup: '', test: '', agents: ['developer', 'reviewer'],
    workflows: ['sentry-fix'], links: { sentryProject: 'billing' } });
}

export function portableSnapshot(db: Storage, owner: string, external?: Options['external']): PortableSettings {
  const { logLevel, logRetentionDays, runRetentionDays } = db.getSettings('data');
  // Outside the training profile a repository belongs to the connection of its computer, so the file has none (S8-13).
  const training = db.runs.mode === 'replay';
  const projects = !training ? [] : db.repos.list().map(item => {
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
    repos: { ...(training && { [localProject.id]: paymentProject(db.access.repo(localProject.id)) }), ...Object.fromEntries(projects) },
    communications: communicationDirectory.filter(p => db.comms(owner).registered(p)).map(({channel,purpose}) => ({channel,purpose})),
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

class Refused extends Error {
  constructor(readonly reason: TransferRefusal['refused']) { super('Settings not transferred'); }
}
class Stale extends Error {}
/** A reason the person can act on goes to the window; anything else stays an internal error. */
function told<T>(work: () => T): T | TransferRefusal {
  try { return work(); } catch (error) {
    if (error instanceof Refused) return transferRefusal.parse({ refused: error.reason });
    throw error;
  }
}

export function settingsTransfer({ home, db, account, external, redactor, runtime }: Options) {
  const file = transferFile(home, redactor.containsSecret), target = join(home, transferName.value);
  function user() {
    const owner = account.owner();
    if (!owner || !account.sessionId() || !db.memory(owner).bound()) throw new Refused('account');
    return owner;
  }
  let pending: { preview: ImportPreview; windows: string[]; fingerprint: string; identity: string; owner: string; session: string } | undefined;
  let applying = false;
  function inspect(owner: string, input: PortableSettings, env: ImportEnvironment) {
    const previous = portableSnapshot(db, owner, external);
    serializeSettings(previous, redactor.containsSecret);
    const plan = planImport(db, owner, previous, input, env);
    if (redactor.containsSecret(JSON.stringify([plan.changes, plan.warnings]))) throw new Error('Unsafe preview');
    return plan;
  }
  function review(path: 'flow.export.toml'): ImportPreview {
    if (applying || !runtime?.active()) throw new Refused('busy');
    pending = undefined;
    transferName.parse(path);
    const owner = user();
    if (!existsSync(target)) throw new Refused('missing');
    let input: ReturnType<typeof file.read>, plan: ReturnType<typeof inspect>;
    try {
      input = file.read();
      plan = inspect(owner, input.value, runtime.environment(owner));
    } catch { throw new Refused('invalid'); }
    const preview = importPreview.parse({ id: randomUUID(), digest: input.digest, format: input.value.format,
      expiresAt: new Date(Date.now() + 300_000).toISOString(), changes: plan.changes, warnings: plan.warnings });
    pending = { preview, windows: plan.windows, fingerprint: input.fingerprint, identity: plan.identity, owner, session: account.sessionId()! };
    return structuredClone(preview);
  }
  function checked(choice: ImportChoice) {
    const saved = pending;
    if (!saved || choice.id !== saved.preview.id || choice.digest !== saved.preview.digest || !runtime?.active() ||
        account.owner(choice.generation) !== saved.owner || account.sessionId() !== saved.session || user() !== saved.owner ||
        Date.now() >= Date.parse(saved.preview.expiresAt)) throw new Stale();
    return saved;
  }
  async function apply(choice: ImportChoice): Promise<ImportReport> {
    if (applying || !runtime) throw new Error('Unavailable import');
    const services = runtime;
    const selected = checked(choice);
    function verify() {
      if (checked(choice) !== selected) throw new Stale();
      try {
        const input = file.read();
        const plan = inspect(selected.owner, input.value, services.environment(selected.owner));
        if (input.fingerprint === selected.fingerprint && input.digest === choice.digest && plan.identity === selected.identity && plan.changes.length)
          return { value: input.value, plan };
      } catch { /* The file or a setting is no longer what was compared. */ }
      throw new Stale();
    }
    applying = true;
    try {
      return await services.exclusive<ImportReport>(async () => {
        verify();
        if (!await services.confirm(selected.preview, selected.windows)) return { confirmed: false };
        verify();
        const backup = await db.snapshot('before-import');
        db.verifyCopy(backup);
        const seal = backupSeal(home, backup);
        const { value, plan } = verify();
        let committed = false;
        await services.prepare(value, plan.groups, () => {
          if (committed || seal !== backupSeal(home, backup) || !db.verifyCopy(backup)) throw new Error('Changed backup');
          const checkedPlan = verify().plan;
          checkedPlan.commit(choice.digest);
          committed = true;
        });
        if (!committed) throw new Error('Import interrupted');
        let refreshRequired = false;
        try { services.notify(plan.groups, plan.ruleIds); } catch { refreshRequired = true; }
        return { confirmed: true, imported: plan.groups, backup, refreshRequired };
      });
    } finally { applying = false; pending = undefined; }
  }
  const handlers: Handlers = {
    'settings.import': path => told(() => review(path)),
    'settings.applyImport': async choice => {
      try { return await apply(choice); } catch (error) {
        if (error instanceof Stale) return { confirmed: false, stale: true };
        throw error;
      }
    },
    'settings.cancelImport': choice => { checked(choice); pending = undefined; return null; },
    'settings.export': () => told(() => {
      if (applying) throw new Refused('busy');
      const value = portableSnapshot(db, user(), external);
      try { serializeSettings(value, redactor.containsSecret); } catch { throw new Refused('secret'); }
      // A file that is not an export of Flow is the person's: it is not replaced.
      try { if (existsSync(target)) file.read(); } catch { throw new Refused('invalid'); }
      return file.write(value, () => db.trackSetting('settings.export.prepared', 'all'));
    }),
  };
  return { handlers };
}
