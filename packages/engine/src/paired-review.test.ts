import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { reviewPayload, type NodeRequest, type RunSummary } from '@flow/shared';
import { prepareWorkspace } from './worktree.js';
import { rehearsal } from './rehearsal.js';

it.each(['refusal', 'changed receipt', 'same thread', 'author revoked', 'reviewer revoked', 'aborted',
  'wrong file', 'modified while waiting', 'new session'])('never acts without an intact independent review · %s', async reason => {
  const home = await mkdtemp(join(tmpdir(), 'flow-receipt-'));
  await prepareWorkspace(home, 'workspace');
  const now = new Date().toISOString();
  const run: RunSummary = { id: randomUUID(), event: { time: now, source: 'sentry', project: 'billing', title: 'Payment', key: 'pay' },
    workflowId: 'sentry-fix', status: 'running', priority: 0, createdAt: now, startedAt: now, finishedAt: null };
  const file = join(home, 'workspace/worktrees', run.id, 'checkout.json');
  const approval = vi.fn(), verify = vi.fn(), started = vi.fn();
  const controller = new AbortController();
  let allowed = true, session = true;
  const work = rehearsal({ home, approval, verify, decision: () => ({ choice: 'return', comment: 'Comment' }),
    session: () => () => { if (!session) throw new Error('Session expired'); },
    guard: () => () => { if (!allowed) throw new Error('Role revoked'); },
    permission: async () => ({ thread: randomUUID(), card: randomUUID(), digest: 'b'.repeat(64) }),
    agent: async ({ role, evidence, round, runId }) => {
      started(role);
      if (!evidence) {
        if (reason === 'author revoked') allowed = false;
        return { outcome: 'fix', model: 'fast', report: 'Fixed', threadId: randomUUID(), patch: {
          path: reason === 'wrong file' ? 'other.json' : 'checkout.json',
          content: '{"currency":"RUB","preventDuplicateCharge":true,"checkRepeatedSubmit":true}',
        } };
      }
      expect(evidence.diff).toContain('+  "preventDuplicateCharge": true');
      const reviewed = createHash('sha256').update(reviewPayload(runId, round, evidence)).digest('hex');
      if (reason === 'reviewer revoked') allowed = false;
      if (reason === 'aborted') controller.abort();
      return { outcome: reason === 'refusal' ? 'reject' : 'accept', model: 'detailed', report: 'Review',
        reviewed: reason === 'changed receipt' ? '0'.repeat(64) : reviewed,
        threadId: reason === 'same thread' ? evidence.author : randomUUID() };
    },
  });
  const step = (kind: NodeRequest['kind']) => work.execute({ run, previous: [], request: { runId: run.id, kind, executionId: '1' },
    signal: controller.signal });
  try {
    await step('checkout');
    if (reason === 'author revoked' || reason === 'wrong file') {
      await expect(step('develop')).rejects.toThrow();
      expect(await readFile(file, 'utf8')).toContain('"preventDuplicateCharge": false');
    } else {
      await step('develop');
      if (reason === 'modified while waiting' || reason === 'new session') {
        await step('review');
        await step('permission');
        if (reason === 'new session') {
          session = false;
          expect(work.expiredSessions()).toEqual([run.id]);
          expect(() => work.checkSession(run.id)).toThrow('Session expired');
          await expect(step('develop')).rejects.toThrow('Session expired');
          expect(started).toHaveBeenCalledTimes(2);
        } else {
          await writeFile(file, '{}');
          await expect(step('verify')).rejects.toThrow();
        }
      } else await expect(step('review')).rejects.toThrow();
    }
    expect(approval).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
  } finally {
    await work.cleanup(run);
    expect(await readdir(join(home, 'workspace/worktrees'))).toEqual([]);
    await rm(home, { recursive: true, force: true });
  }
}, 15_000);
