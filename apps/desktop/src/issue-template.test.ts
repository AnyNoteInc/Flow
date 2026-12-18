import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { N8nApi } from '@flow/engine';
import { issueTemplate } from './issue-template';

it('ignores stale registration acknowledgements and never attaches an edited workflow', async () => {
  const home = mkdtempSync(join(tmpdir(), 'flow-template-'));
  try {
    mkdirSync(join(home, 'workflows'));
    const attach = vi.fn();
    const onChange = vi.fn();
    const template = issueTemplate({ home, attach, onChange });
    let resume!: () => void;
    const waiting = new Promise<void>(resolve => { resume = resolve; });
    const client = { request: vi.fn(async (_: string, path: string) => {
      await waiting;
      return { id: 'sample', active: path.endsWith('activate') };
    }) } as unknown as N8nApi;
    const ready = template.connect(client);
    expect(template.summary().state).toBe('loading');
    expect(template.refresh()).toBe(ready);
    template.disconnect();
    resume();
    await ready;
    expect(template.summary().state).toBe('offline');
    expect(attach).not.toHaveBeenCalled();
    const failed = { request: vi.fn().mockRejectedValue(new Error('Offline')) } as unknown as N8nApi;
    await template.connect(failed);
    expect(template.summary().state).toBe('unavailable');
    await template.connect(client);
    expect(template.summary()).toMatchObject({ state: 'active', draft: false });
    writeFileSync(join(home, 'workflows/sentry-fix.json'), '{"name":"Changed"}');
    await template.refresh();
    expect(template.summary()).toMatchObject({ state: 'lastValid', draft: true });
    expect(attach).toHaveBeenCalledOnce();
    template.disconnect();
    await template.connect(client);
    expect(template.summary().state).toBe('lastValid');
    expect(attach).toHaveBeenCalledTimes(2);
    const restarted = issueTemplate({ home, attach, onChange });
    await restarted.connect(client);
    expect(restarted.summary().state).toBe('invalid');
    expect(attach).toHaveBeenCalledTimes(2);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
