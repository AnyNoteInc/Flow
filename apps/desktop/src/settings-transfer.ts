import { communicationDirectory } from '@flow/integrations';
import { randomUUID } from 'node:crypto';
import { planImport, type ImportEnvironment } from './import-plan';
import { backupSeal } from './maintenance';
import { serializeSettings, transferFile } from '@flow/config';
import type { Storage } from '@flow/db';
import type { Redactor } from '@flow/logging';
import { importPreview, transferName, type ImportGroup, type ImportChoice, type ImportPreview, type ImportReport, internalTool, policyKey, portableSettings, projectForTransfer, sourceKind, toolRole, type PortableSettings } from '@flow/shared';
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
    confirm(preview: ImportPreview): Promise<boolean>;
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

export function settingsTransfer({ home, db, account, external, redactor, runtime }: Options) {
  const file = transferFile(home, redactor.containsSecret);
  function user() {
    const owner = account.owner();
    if (!owner || !account.sessionId() || db.runs.mode !== 'replay') throw new Error('Training account required');
    return owner;
  }
  let pending: { preview: ImportPreview; fingerprint: string; identity: string; owner: string; session: string } | undefined;
  let applying = false;
  function inspect(owner: string, input: PortableSettings, env: ImportEnvironment) {
    const previous = portableSnapshot(db, owner, external);
    serializeSettings(previous, redactor.containsSecret);
    const plan = planImport(db, owner, previous, input, env);
    if (redactor.containsSecret(JSON.stringify([plan.changes, plan.warnings]))) throw new Error('Unsafe preview');
    return plan;
  }
  function review(path: 'flow.export.toml'): ImportPreview {
    if (applying || !runtime?.active()) throw new Error('Unavailable import');
    pending = undefined;
    transferName.parse(path);
    const owner = user();
    const input = file.read();
    const plan = inspect(owner, input.value, runtime.environment(owner));
    const preview = importPreview.parse({ id: randomUUID(), digest: input.digest, format: input.value.format,
      expiresAt: new Date(Date.now() + 300_000).toISOString(), changes: plan.changes, warnings: plan.warnings });
    pending = { preview, fingerprint: input.fingerprint, identity: plan.identity, owner, session: account.sessionId()! };
    return structuredClone(preview);
  }
  function checked(choice: ImportChoice) {
    const saved = pending;
    if (!saved || choice.id !== saved.preview.id || choice.digest !== saved.preview.digest || !runtime?.active() ||
        account.owner(choice.generation) !== saved.owner || account.sessionId() !== saved.session || user() !== saved.owner ||
        Date.now() >= Date.parse(saved.preview.expiresAt)) throw new Error('Expired import preview');
    return saved;
  }
  async function apply(choice: ImportChoice): Promise<ImportReport> {
    if (applying || !runtime) throw new Error('Unavailable import');
    const services = runtime;
    const selected = checked(choice);
    function verify() {
      if (checked(choice) !== selected) throw new Error('Cancelled import');
      const input = file.read();
      if (input.fingerprint !== selected.fingerprint || input.digest !== choice.digest) throw new Error('Changed import');
      const { owner } = selected;
      const plan = inspect(owner, input.value, services.environment(owner));
      if (plan.identity !== selected.identity || !plan.changes.length) throw new Error('Changed settings');
      return { value: input.value, plan };
    }
    applying = true;
    try {
      return await services.exclusive<ImportReport>(async () => {
        verify();
        if (!await services.confirm(selected.preview)) return { confirmed: false };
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
    'settings.import': review,
    'settings.applyImport': apply,
    'settings.cancelImport': choice => { checked(choice); pending = undefined; return null; },
    'settings.export': () => {
      if (applying) throw new Error('Import in progress');
      const value = portableSnapshot(db, user(), external);
      return file.write(value, () => db.trackSetting('settings.export.prepared', 'all'));
    },
  };
  return { handlers };
}
