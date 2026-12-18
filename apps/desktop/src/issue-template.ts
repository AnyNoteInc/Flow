import { readIssueWorkflow } from '@flow/config';
import { installWorkflow, type InstalledWorkflow, type N8nApi } from '@flow/engine';
import type { WorkflowSummary } from '@flow/shared';

interface Options {
  home: string;
  attach: (api: N8nApi, workflow: InstalledWorkflow) => void;
  onChange: (status: WorkflowSummary) => void;
}

// Only the reviewed template can be activated in a local replay. Changes that
// are not trusted must not replace a working copy or interrupt a waiting run.
export function issueTemplate({ home, attach, onChange }: Options) {
  let state: WorkflowSummary['state'] = 'offline';
  interface Connection { api: N8nApi; attached: boolean; loading?: Promise<void> }
  let current: Connection | undefined;
  let trusted: ReturnType<typeof readIssueWorkflow> | undefined;
  const summary = (): WorkflowSummary => ({
    id: 'sentry-fix', name: 'Разбор ошибок', state, draft: state === 'lastValid' || state === 'invalid',
  });
  function update(next: WorkflowSummary['state']) {
    if (state === next) return;
    state = next;
    onChange(summary());
  }
  async function load(link: Connection, seed: boolean) {
    let graph;
    try { graph = readIssueWorkflow(home, seed && !trusted); }
    catch {
      if (!trusted || link.attached) { update(link.attached ? 'lastValid' : 'invalid'); return; }
      graph = trusted;
    }
    if (link.attached) { update('active'); return; }
    update('loading');
    try {
      const workflow = await installWorkflow(link.api, 'sentry-fix', graph);
      if (current !== link) return;
      attach(link.api, workflow);
      link.attached = true;
      trusted = graph;
      // The source may have changed while n8n was acknowledging activation.
      try { readIssueWorkflow(home, false); update('active'); }
      catch { update('lastValid'); }
    } catch { if (current === link) update('unavailable'); }
  }
  function refresh(seed = false) {
    const link = current;
    if (!link) return Promise.resolve();
    return link.loading ??= load(link, seed).finally(() => { link.loading = undefined; });
  }
  return {
    summary, refresh,
    connect(api: N8nApi) {
      current = { api, attached: false };
      return refresh(true);
    },
    disconnect() { current = undefined; update('offline'); },
  };
}
