import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { replayTransport, type Transport } from '@flow/codex-client';
import { createHost } from '../src/host.js';

// S6-14: process memory lives in state/codex-runs with its own sign-in. Every
// app-server is a replay transport behind a recorder labelled with its CODEX_HOME.
type Sent = { home: string; method: string; params?: Record<string, unknown> };
const answer = '{"report":"Готово"}';

async function setup(runsIdentity: { index: number; signedOut?: boolean } = { index: 0 }, reply = answer) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'flow-runs-'));
  const chatHome = join(root, 'state', 'codex');
  const runsHome = join(root, 'state', 'codex-runs');
  const cwd = join(root, 'workspace', 'chat');
  for (const path of [chatHome, runsHome, cwd]) await mkdir(path, { recursive: true });
  const sent: Sent[] = [];
  const recorded = (home: string, inner: Transport): Transport => ({
    start: (receive, closed) => inner.start(receive, closed),
    send(message) {
      const { method, params } = message as { method: string; params?: Record<string, unknown> };
      sent.push({ home, method, params });
      inner.send(message);
    },
    close: () => inner.close(),
  });
  const turns = { turns: [{ input: 'Ошибка оплаты.', answer: reply }] };
  const live = vi.fn((_sealed: boolean, memory: boolean) => {
    const home = memory ? runsHome : chatHome;
    return recorded(home, replayTransport(home, 'test', turns));
  });
  const post = vi.fn();
  const host = createHost({ home: chatHome, cwd, version: 'test', post, live,
    transport: () => recorded(chatHome, replayTransport(chatHome, 'test', turns, undefined, { index: 0 })),
    runs: () => recorded(runsHome, replayTransport(runsHome, 'test', turns, undefined, { ...runsIdentity })) });
  const call = async (request: Record<string, unknown>) => {
    const id = randomUUID();
    await host.handle({ id, ...request });
    return post.mock.calls.map(([message]) => message).filter(message => message.id === id).at(-1);
  };
  const thread = (memory?: true, output?: 'triage') => {
    const threadId = randomUUID();
    return call({ method: 'graphAgent', task: { threadId, role: 'analyst', model: 'default', input: 'Ошибка оплаты.',
      prompt: 'Сверь итог.', ...(memory && { memory }), ...(output && { output }) } });
  };
  const starts = (home: string) => sent.filter(item => item.home === home && item.method === 'thread/start');
  return { chatHome, runsHome, sent, live, call, thread, starts,
    close: async () => { await host.close(); await rm(root, { recursive: true, force: true }); } };
}

it('runs a process thread with memory in its own CODEX_HOME and never in the chat profile', async () => {
  const context = await setup();
  try {
    expect(await context.call({ method: 'runsStatus' })).toEqual(expect.objectContaining({ type: 'runsAccount', state: 'ready' }));
    expect(await context.thread(true)).toMatchObject({ type: 'graphAgent', answer: { report: 'Готово' } });
    expect(context.live).toHaveBeenLastCalledWith(true, true, undefined);
    const [start] = context.starts(context.runsHome);
    expect(start!.params!.config).toMatchObject({ 'features.memories': true, 'memories.use_memories': true,
      'memories.generate_memories': true, 'memories.disable_on_external_context': false, 'features.plugins': false });
    expect(context.sent).toContainEqual(expect.objectContaining({ home: context.runsHome, method: 'thread/memoryMode/set',
      params: expect.objectContaining({ mode: 'enabled' }) }));
    // The chat profile never opened a process thread and never had its memory touched.
    expect(context.starts(context.chatHome)).toEqual([]);
    expect(context.sent.filter(item => item.home === context.chatHome && item.method === 'thread/memoryMode/set')).toEqual([]);
  } finally { await context.close(); }
});

it('turns use_memories and generate_memories off for a process with memory switched off', async () => {
  const context = await setup();
  try {
    expect(await context.thread()).toMatchObject({ type: 'graphAgent' });
    expect(context.live).toHaveBeenLastCalledWith(true, false, undefined);
    expect(context.starts(context.runsHome)).toEqual([]);
    const [start] = context.starts(context.chatHome);
    expect(start!.params!.config).toMatchObject({ 'features.memories': false, 'memories.use_memories': false,
      'memories.generate_memories': false });
    expect(context.sent).toContainEqual(expect.objectContaining({ home: context.chatHome, method: 'thread/memoryMode/set',
      params: expect.objectContaining({ mode: 'disabled' }) }));
  } finally { await context.close(); }
});

it.each([
  ['signed out', { index: 0, signedOut: true }, 'signedOut'],
  ['signed in as someone else', { index: 1 }, 'otherAccount'],
] as const)('runs without memory while the process profile is %s', async (_, identity, state) => {
  const context = await setup(identity);
  try {
    expect(await context.call({ method: 'runsStatus' })).toMatchObject({ state });
    expect(await context.thread(true)).toMatchObject({ type: 'graphAgent' });
    expect(context.live).toHaveBeenLastCalledWith(true, false, undefined);
    expect(context.starts(context.runsHome)).toEqual([]);
    expect(context.starts(context.chatHome)[0]!.params!.config).toMatchObject({ 'memories.use_memories': false });
  } finally { await context.close(); }
});

it('resets and signs out each profile separately; signing out of the app signs out of both', async () => {
  const context = await setup();
  const calls = (home: string, method: string) => context.sent.filter(item => item.home === home && item.method === method).length;
  try {
    expect(await context.call({ method: 'runsReset' })).toMatchObject({ type: 'ok' });
    expect(calls(context.runsHome, 'memory/reset')).toBe(1);
    expect(calls(context.chatHome, 'memory/reset')).toBe(0);
    await context.call({ method: 'status' });
    expect(await context.call({ method: 'memoryReset' })).toMatchObject({ type: 'ok' });
    expect(calls(context.chatHome, 'memory/reset')).toBe(1);
    expect(calls(context.runsHome, 'memory/reset')).toBe(1);
    expect(await context.call({ method: 'runsLogout' })).toMatchObject({ type: 'ok' });
    expect(calls(context.chatHome, 'account/logout')).toBe(0);
    expect(await context.call({ method: 'runsStatus' })).toMatchObject({ state: 'signedOut' });
    // The recorded sign-in picks another account: it is reported and never used.
    expect(await context.call({ method: 'runsLogin' })).toMatchObject({ type: 'runsAccount', state: 'otherAccount' });
    expect(await context.thread(true)).toMatchObject({ type: 'graphAgent' });
    expect(context.live).toHaveBeenLastCalledWith(true, false, undefined);
    await context.call({ method: 'logout' });
    expect(calls(context.chatHome, 'account/logout')).toBe(1);
    expect(calls(context.runsHome, 'account/logout')).toBe(2);
  } finally { await context.close(); }
});

// S6-15: another person signs in on the same Mac, in both places.
it('does not show the memory of one account to another until it is reset', async () => {
  const context = await setup();
  try {
    expect(await context.call({ method: 'runsStatus' })).toMatchObject({ state: 'ready' });
    const mark = join(context.runsHome, 'memory-owner');
    const own = await readFile(mark, 'utf8');
    expect(own).toMatch(/^[a-f0-9]{64}$/);
    await writeFile(mark, 'f'.repeat(64));
    expect(await context.call({ method: 'runsStatus' })).toMatchObject({ state: 'otherMemory' });
    expect(await context.thread(true)).toMatchObject({ type: 'graphAgent' });
    expect(context.starts(context.runsHome)).toEqual([]);
    expect(context.starts(context.chatHome)[0]!.params!.config).toMatchObject({ 'memories.use_memories': false });
    expect(await context.call({ method: 'runsReset' })).toMatchObject({ type: 'ok' });
    expect(await context.call({ method: 'runsStatus' })).toMatchObject({ state: 'ready' });
    expect(await readFile(mark, 'utf8')).toBe(own);
  } finally { await context.close(); }
});

it('has no process profile in recorded runs', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'flow-runs-'));
  const post = vi.fn();
  const host = createHost({ home: root, cwd: join(root, 'workspace', 'chat'), version: 'test', post, workflowFixture: { turns: [] },
    transport: () => replayTransport(root, 'test', { turns: [] }) });
  try {
    await host.handle({ id: 'status', method: 'runsStatus' });
    expect(post).toHaveBeenLastCalledWith({ id: 'status', type: 'runsAccount', state: 'unavailable' });
    await host.handle({ id: 'reset', method: 'runsReset' });
    expect(post).toHaveBeenLastCalledWith({ id: 'reset', type: 'fault', code: 'unauthorized' });
  } finally { await host.close(); await rm(root, { recursive: true, force: true }); }
});

// S6-17.5: a live triage answers with fixed fields; the draft exists only when an answer is needed.
it.each([
  [{ group: 'draft', urgent: true, reason: ' Ждут\nответа. ', draft: 'Да, готово.\nАнна' }, { group: 'draft', urgent: true, reason: 'Ждут ответа.', draft: 'Да, готово.\nАнна' }],
  [{ group: 'draft', urgent: false, reason: '', draft: '  ' }, { group: 'manual', urgent: false, reason: 'Codex не пояснил решение.' }],
  [{ group: 'info', urgent: false, reason: 'Рассылка.', draft: 'Спасибо!' }, { group: 'info', urgent: false, reason: 'Рассылка.' }],
])('triages a message with a fixed schema in a sealed thread', async (reply, expected) => {
  const context = await setup(undefined, JSON.stringify(reply));
  try {
    const result = await context.thread(undefined, 'triage');
    expect(JSON.parse(result.answer.report)).toEqual(expected);
    expect(context.live).toHaveBeenLastCalledWith(true, false, undefined);
    const turn = context.sent.find(item => item.method === 'turn/start')!.params!;
    expect(turn.outputSchema).toMatchObject({ required: ['group', 'urgent', 'reason', 'draft'], additionalProperties: false });
  } finally { await context.close(); }
});

it('refuses a triage answer outside its schema', async () => {
  const context = await setup(undefined, JSON.stringify({ group: 'send', urgent: true, reason: 'x', draft: 'y' }));
  try { expect(await context.thread(undefined, 'triage')).toMatchObject({ type: 'fault' }); } finally { await context.close(); }
});
