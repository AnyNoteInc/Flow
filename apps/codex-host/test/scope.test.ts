import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { replayTransport, type Transport } from '@flow/codex-client';
import { withoutCode } from '@flow/shared';
import { createHost } from '../src/host.js';
import workflowFixture from './fixtures/workflow.json' with { type: 'json' };

// S6-13: what a live process thread hands to Codex. The "live" app-server is
// a replay transport behind a recorder, so nothing leaves this machine.
const input = [
  'Sentry: повторная оплата в корзине.',
  '```ts',
  "const marker = 'CODE-FENCE';",
  '```',
  'diff --git a/src/Cart.ts b/src/Cart.ts',
  '@@ -1 +1 @@',
  "-const flag = 'CODE-DIFF-OLD';",
  "+const flag = 'CODE-DIFF-NEW';",
  '  12 | refund(order) // CODE-FRAME',
  'Проверь, повторяется ли списание.',
].join('\n');
const prompt = 'Опиши причину.\n    return charge(order); // CODE-PROMPT';
const answer = '{"report":"Причина найдена"}';
const note = { id: 'm-payment', revision: 'a'.repeat(64), scope: { kind: 'agent', key: 'analyst' },
  source: { kind: 'run', id: 'PAY-241', internal: false, external: 'no' },
  text: 'Сверять повтор списания: `guard(order) // CODE-NOTE`.' };

async function setup(foreign = false) {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-scope-'));
  const cwd = join(home, 'workspace', 'chat');
  const repo = join(home, 'workspace', 'repos', 'catalog-api');
  const codex = join(home, 'state', 'codex');
  await mkdir(cwd, { recursive: true });
  await mkdir(codex, { recursive: true });
  await mkdir(join(repo, 'src'), { recursive: true });
  await writeFile(join(repo, 'AGENTS.md'), 'CODE-AGENTS');
  await writeFile(join(repo, 'src', 'RefundService.ts'), 'CODE-FILE');
  const sent: { method: string; params?: Record<string, unknown> }[] = [];
  const opened: string[][] = [];
  const live = vi.fn<(sealed: boolean, memory: boolean) => Transport>(() => {
    const inner = replayTransport(codex, 'test', { turns: [
      { input: withoutCode(input), answer }, { input, answer },
    ] });
    const transport: Transport = {
      start(receive, closed) {
        inner.start(message => {
          const result = (message as { result?: { thread?: unknown; cwd?: string; instructionSources?: string[] } }).result;
          if (foreign && result?.thread) result.instructionSources = [join(repo, 'AGENTS.md')];
          receive(message);
        }, closed);
      },
      send(message) {
        const request = message as { method: string; params?: Record<string, unknown> };
        sent.push(request);
        if (request.method === 'thread/start') opened.push(readdirSync(String(request.params!.cwd)));
        inner.send(message);
      },
      close: () => inner.close(),
    };
    return transport;
  });
  const post = vi.fn();
  const host = createHost({ home: codex, cwd, version: 'test', post, live,
    transport: () => { throw new Error('No chat in this test'); } });
  const run = async (scope?: unknown) => {
    const threadId = randomUUID();
    await host.handle({ id: threadId, method: 'graphAgent',
      task: { threadId, role: 'analyst', model: 'default', input, prompt, context: [note], ...(scope ? { scope } : {}) } });
    return post.mock.lastCall![0];
  };
  return { home, repo, sent, opened, live, host, run,
    close: async () => { await host.close(); await rm(home, { recursive: true, force: true }); } };
}

const traffic = (sent: { method: string; params?: Record<string, unknown> }[]) =>
  JSON.stringify(sent.filter(item => ['thread/start', 'turn/start'].includes(item.method)));

it.each([
  ['the perimeter flag', { code: false, reason: 'perimeter' }],
  ['no repository named by the core', undefined],
])('a thread under %s gets no code and no screen', async (_, scope) => {
  const context = await setup();
  try {
    expect(await context.run(scope)).toMatchObject({ type: 'graphAgent', answer: { report: 'Причина найдена' } });
    expect(context.live).toHaveBeenCalledWith(true, false, undefined);
    const start = context.sent.find(item => item.method === 'thread/start')!;
    const folder = String(start.params!.cwd);
    expect(folder.startsWith(join(context.home, 'workspace', 'sealed') + '/')).toBe(true);
    expect(context.opened).toEqual([[]]);
    expect(existsSync(folder)).toBe(false);
    expect(start.params!.config).toMatchObject({ 'features.computer_use': false, 'features.plugins': false, 'features.shell_tool': false });
    const text = traffic(context.sent);
    expect(text).toContain('Сверять повтор списания: [код скрыт].');
    for (const marker of ['CODE-NOTE', 'CODE-FENCE', 'CODE-DIFF', 'CODE-FRAME', 'CODE-PROMPT', 'CODE-AGENTS', 'CODE-FILE', 'catalog-api'])
      expect(text).not.toContain(marker);
    expect(text).toContain('Проверь, повторяется ли списание.');
    expect(text).toContain('[код скрыт: репозиторий не покидает периметр]');
  } finally { await context.close(); }
});

it('a thread for a repository without the flag works in its checkout with the full text', async () => {
  const context = await setup();
  try {
    expect(await context.run({ code: true, repository: 'catalog-api', location: 'workspace/repos/catalog-api' }))
      .toMatchObject({ type: 'graphAgent' });
    expect(context.live).toHaveBeenCalledWith(false, false, undefined);
    const start = context.sent.find(item => item.method === 'thread/start')!;
    expect(start.params!.cwd).toBe(context.repo);
    const text = traffic(context.sent);
    expect(text).toContain('CODE-DIFF-NEW');
    expect(text).toContain('CODE-PROMPT');
    expect(text).toContain('CODE-NOTE');
  } finally { await context.close(); }
});

it('stops a sealed thread that picked up a project AGENTS.md', async () => {
  const context = await setup(true);
  try {
    expect(await context.run({ code: false, reason: 'perimeter' })).toMatchObject({ type: 'fault', code: 'failed' });
    expect(context.sent.some(item => item.method === 'turn/start')).toBe(false);
  } finally { await context.close(); }
});

it('refuses a code location outside the repositories folder', async () => {
  const context = await setup();
  try {
    await mkdir(join(context.home, 'workspace', 'other'), { recursive: true });
    expect(await context.run({ code: true, repository: 'catalog-api', location: 'workspace/repos/missing' }))
      .toMatchObject({ type: 'fault', code: 'unauthorized' });
    expect(context.live).not.toHaveBeenCalled();
  } finally { await context.close(); }
});

it('keeps sealed developer, reviewer and screen threads out of recorded runs', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-scope-'));
  const runId = randomUUID();
  await mkdir(join(home, 'workspace', 'chat'), { recursive: true });
  await mkdir(join(home, 'workspace', 'worktrees', runId), { recursive: true });
  const post = vi.fn();
  const host = createHost({ home, cwd: join(home, 'workspace', 'chat'), version: 'test', post, workflowFixture,
    transport: () => replayTransport(home, 'test', workflowFixture) });
  try {
    const scope = { code: false, reason: 'perimeter' };
    await host.handle({ id: 'dev', method: 'workflow', task: { runId, threadId: randomUUID(), round: 1, role: 'developer', scope } });
    expect(post).toHaveBeenLastCalledWith({ id: 'dev', type: 'fault', code: 'unauthorized' });
    await host.handle({ id: 'screen', method: 'screenPlay', runId, threadId: randomUUID(), scope });
    expect(post).toHaveBeenLastCalledWith({ id: 'screen', type: 'fault', code: 'unauthorized' });
    // Replay without a scope is the unchanged training scenario.
    await host.handle({ id: 'replay', method: 'workflow', task: { runId, threadId: randomUUID(), round: 1, role: 'developer' } });
    expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'replay', type: 'workflow' }));
  } finally { await host.close(); await rm(home, { recursive: true, force: true }); }
});
