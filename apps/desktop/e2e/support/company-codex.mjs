#!/usr/bin/env node
// S6-17.7: answers in place of the Codex app-server in the rehearsal build (company-package.mjs).
// It speaks the JSON-RPC of the pinned version and plays the agents of the processes and of the chat
// (company-chat.mjs); no model, no account, no network. What the application asked is written next to CODEX_HOME for the test to read.
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { replayTerminalTransport } from '../../../../packages/codex-client/dist/terminal.js';
import { companyChat } from './company-chat.mjs';

const args = process.argv.slice(2);
const home = process.env.CODEX_HOME;
const { codex: version } = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../versions.json'), 'utf8'));
const record = entry => appendFileSync(join(dirname(home), 'rehearsal.jsonl'), JSON.stringify(entry) + '\n');

if (args[0] !== 'app-server') process.exit(2);

const threads = new Map(), signedOut = join(home, 'rehearsal-signed-out');
const send = message => process.stdout.write(JSON.stringify(message) + '\n');
const chat = companyChat({ home, args, send, record });
// S8-12: the person's terminals, on pipes. The rehearsal build names a plain shell with a home in the test profile.
const terminals = replayTerminalTransport();
terminals.start(send);

// S8-11: an agent of a process, longer than the 500 characters a run shows, and the summary of the letters it is given.
const report = text => ({ report: 'Разобрано. ' + 'Подробность по пункту. '.repeat(40) + 'Писем: ' + (text.match(/ МСК · /g)?.length ?? 0) + '.' });
const summaries = text => ({ items: JSON.parse(text).map(({ id, subject }) => ({ id, summary: 'Сводка письма «' + subject + '».' })) });
function answer(params) {
  const fields = params.outputSchema?.properties ?? {};
  const text = params.input[0].text;
  // S8-10: a condition of an observation in words.
  if (fields.match) {
    const { now } = JSON.parse(text), match = /готов/i.test(now);
    return { match, summary: match ? 'Сборка готова.' : 'Сборка ещё идёт.' };
  }
  if (fields.items) return summaries(text);
  if (fields.report && !fields.outcome) return report(text);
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
    // S8-06: the step that leaves a comment works with the servers it was given.
    if (chat.active && (!params.outputSchema || threads.get(threadId).instructions.includes('Оставь комментарий'))) return void chat.turn(threadId, turnId, params.input[0].text);
    let status = 'completed';
    try {
      const thread = threads.get(threadId);
      // Longer than the 25 seconds n8n once allowed for a check.
      if (thread.instructions.includes('Не торопись.')) await delay(27_000);
      const result = answer(params);
      record({ sandbox: thread.sandbox, prompt: params.input[0].text, tools: chat.active, ephemeral: thread.ephemeral });
      send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', phase: 'final_answer', text: JSON.stringify(result) } } });
    } catch (error) { record({ failed: String(error) }); status = 'failed'; }
    return send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status } } });
  }
  const handler = methods[method];
  if (!handler) { record({ refused: method }); return send({ id, error: { code: -32601, message: 'Unknown method' } }); }
  send({ id, result: handler(params) });
});
