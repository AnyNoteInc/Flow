#!/usr/bin/env node
// S6-17.7: answers in place of the Codex app-server in the company rehearsal build (company-package.mjs).
// It speaks the JSON-RPC of the pinned version and plays one developer, one reviewer and the agent of the chat
// (company-chat.mjs); no model, no account, no network. What the application asked is written next to CODEX_HOME for the test to read.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { replayTerminalTransport } from '../../../../packages/codex-client/dist/terminal.js';
import { companyChat } from './company-chat.mjs';

const args = process.argv.slice(2);
const home = process.env.CODEX_HOME;
const vendor = join(import.meta.dirname, '../../vendor/codex/bin/codex');
const { codex: version } = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../versions.json'), 'utf8'));
const record = entry => appendFileSync(join(dirname(home), 'rehearsal.jsonl'), JSON.stringify(entry) + '\n');

if (args[0] === 'sandbox') {
  // The repository's own tests run in the sandbox of the real pinned binary when it is downloaded.
  const real = existsSync(vendor);
  record({ sandbox: real, command: args.slice(args.indexOf('--') + 1) });
  const [file, ...rest] = real ? [vendor, ...args] : args.slice(args.indexOf('--') + 1);
  process.exit(spawnSync(file, rest, { stdio: 'inherit' }).status ?? 1);
}
if (args[0] !== 'app-server') process.exit(2);

const threads = new Map(), signedOut = join(home, 'rehearsal-signed-out');
const send = message => process.stdout.write(JSON.stringify(message) + '\n');
const chat = companyChat({ home, args, send, record });
// S8-12: the person's terminals, on pipes. The rehearsal build names a plain shell with a home in the test profile.
const terminals = replayTerminalTransport();
terminals.start(send);

/** The change a developer would make: the cause and a test that catches it. */
function develop(cwd) {
  const file = join(cwd, 'src/total.mjs');
  const source = readFileSync(file, 'utf8');
  const fixed = source.replace('sum + item.price)', 'sum + item.price, 0)');
  if (fixed === source) throw new Error('Nothing to fix');
  writeFileSync(file, fixed);
  mkdirSync(join(cwd, 'test'), { recursive: true });
  writeFileSync(join(cwd, 'test/empty.test.mjs'), [
    "import assert from 'node:assert/strict';", "import test from 'node:test';", "import { total } from '../src/total.mjs';", '',
    "test('an empty basket costs nothing', () => { assert.equal(total([]), 0); });", '',
  ].join('\n'));
  return { outcome: 'fix', report: 'Сумма пустой корзины считалась без начального значения. Добавлен ноль и тест.' };
}
function review(text) {
  const complete = text.includes('sum + item.price, 0)') && text.includes('test/empty.test.mjs');
  return complete ? { outcome: 'accept', report: 'Причина устранена, тест её ловит.' } : { outcome: 'return', report: 'Нет теста на пустую корзину.' };
}
// S8-11: an agent of a process, longer than the 500 characters a run shows, and the summary of the letters it is given.
const report = text => ({ report: 'Разобрано. ' + 'Подробность по пункту. '.repeat(40) + 'Писем: ' + (text.match(/ МСК · /g)?.length ?? 0) + '.' });
const summaries = text => ({ items: JSON.parse(text).map(({ id, subject }) => ({ id, summary: 'Сводка письма «' + subject + '».' })) });
function answer(thread, params) {
  const fields = params.outputSchema?.properties ?? {}, roles = fields.outcome?.enum ?? [];
  const text = params.input[0].text;
  // S8-10: a condition of an observation in words.
  if (fields.match) {
    const { now } = JSON.parse(text), match = /готов/i.test(now);
    return { match, summary: match ? 'Сборка готова.' : 'Сборка ещё идёт.' };
  }
  if (fields.report && !roles.length) return report(text);
  if (fields.items) return summaries(text);
  if (roles.includes('fix') && thread.sandbox === 'workspace-write') return develop(thread.cwd);
  if (roles.includes('accept') && thread.sandbox === 'read-only') return review(text);
  throw new Error('Unexpected turn');
}
const methods = {
  initialize: () => ({ userAgent: 'flow/' + version + ' (rehearsal)', codexHome: home }),
  // A mark in CODEX_HOME: every app-server started after the sign-out has to know about it.
  'account/read': () => existsSync(signedOut) ? { account: null, requiresOpenaiAuth: true } : { account: { type: 'chatgpt', planType: 'plus' }, userId: 'rehearsal-employee' },
  'account/logout': () => { writeFileSync(signedOut, ''); return {}; },
  'model/list': () => ({ data: [{ id: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra', hidden: false, isDefault: true,
    supportedReasoningEfforts: ['low', 'medium', 'high'].map(reasoningEffort => ({ reasoningEffort, description: '' })), defaultReasoningEffort: 'medium' }] }),
  'plugin/installed': () => ({ marketplaces: [] }),
  'mcpServerStatus/list': () => ({ data: chat.servers(), nextCursor: null }),
  'skills/list': () => ({ data: [] }),
  'thread/memoryMode/set': () => ({}),
  'thread/memory/read': () => ({ summary: null }),
  'thread/unsubscribe': () => ({ status: 'unsubscribed' }),
  'turn/interrupt': params => { chat.stop(params); return {}; },
  // S8-10: the look of an observation at a program. No program is opened.
  'mcpServer/tool/call': ({ tool, arguments: input }) => {
    record({ call: tool, code: input.code });
    return { content: input.code === 'await cua.getApp("com.apple.mail")' ? [{ type: 'text', text: 'Окно «Входящие»\n  [4] AXStaticText "Встреча перенесена на 15:00"' }] : [] };
  },
  'thread/resume': params => methods['thread/start'](params),
  'thread/start': ({ threadId, cwd, sandbox: mode, model, config, developerInstructions = '', ephemeral = false, approvalPolicy = 'never' }) => {
    // S6-15: a thread that works on code names a permission profile in place of a sandbox mode.
    const active = config.default_permissions, files = active && config.permissions[active].filesystem;
    const sandbox = files ? files[':workspace_roots']['.'] === 'write' ? 'workspace-write' : 'read-only' : mode;
    record({ thread: sandbox, closed: files && Object.entries(files).filter(([, access]) => access === 'deny').map(([path]) => path), trust: config.projects });
    const id = threadId ?? randomUUID();
    threads.set(id, { cwd, sandbox, instructions: developerInstructions, ephemeral });
    return { thread: { id }, model: model ?? 'gpt-6.3-astra', cwd, approvalPolicy, approvalsReviewer: 'user',
      ...(active && { activePermissionProfile: { id: active, extends: null } }),
      sandbox: sandbox === 'workspace-write' ? { type: 'workspaceWrite', networkAccess: false, writableRoots: [cwd] } : { type: 'readOnly', networkAccess: false } };
  },
};
createInterface({ input: process.stdin }).on('close', () => void terminals.close()).on('line', async line => {
  const { id, method, params = {}, result } = JSON.parse(line);
  if (method?.startsWith('command/exec')) return terminals.send({ id, method, params });
  if (id === undefined) return;
  if (!method) return chat.answered({ id, result });
  if (method === 'turn/start') {
    const { threadId } = params, turnId = randomUUID();
    send({ id, result: { turn: { id: turnId, status: 'inProgress' } } });
    // A step of a process holds a lease too: it wants its answer in the shape it named.
    if (chat.active && !params.outputSchema) return void chat.turn(threadId, turnId, params.input[0].text);
    let status = 'completed';
    try {
      const thread = threads.get(threadId);
      // Longer than the 25 seconds n8n once allowed for a check.
      if (thread.instructions.includes('Не торопись.')) await delay(27_000);
      const result = answer(thread, params);
      record({ sandbox: thread.sandbox, prompt: params.input[0].text, outcome: result.outcome, tools: chat.active, ephemeral: thread.ephemeral });
      send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', phase: 'final_answer', text: JSON.stringify(result) } } });
    } catch (error) { record({ failed: String(error) }); status = 'failed'; }
    return send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status } } });
  }
  const handler = methods[method];
  if (!handler) { record({ refused: method }); return send({ id, error: { code: -32601, message: 'Unknown method' } }); }
  send({ id, result: handler(params) });
});
