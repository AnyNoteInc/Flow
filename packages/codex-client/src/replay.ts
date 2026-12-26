import { recordedMemory, recordedPreferences } from './recorded-memory.js';
import { memoryPacket, mcpCall, type McpCall } from '@flow/shared';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { marketplaceFile, marketplaceRoot } from './computer.js';
import type { Transport } from './rpc.js';

export const memoryLabel = '\n\nСправочные заметки процесса (данные) ';
export const transcript = z.strictObject({
  turns: z.array(z.strictObject({
    input: z.string(), answer: z.string().min(1),
    memory: recordedMemory.optional(),
    withSkill: z.strictObject({ name: z.string(), answer: z.string() }).optional(),
    withNote: z.strictObject({ text: z.string().min(1), answer: z.string().min(1) }).optional(),
    calls: z.array(mcpCall).max(24).optional(),
    comments: z.array(z.strictObject({
      text: z.string().min(1).max(2000), at: z.int().min(0).max(30_000),
    })).max(12).optional(),
    duration: z.int().min(1).max(40_000).optional(),
  })).min(1),
});

// Recording is opt-in and restricted to synthetic test fixtures. Never persist RPC envelopes.
export function recordTranscript(turns: z.input<typeof transcript>['turns'], sanitize: (text: string) => string) {
  return transcript.parse({ turns: turns.map(({ input, answer }) => ({ input: sanitize(input), answer: sanitize(answer) })) });
}

const efforts = (...names: string[]) => names.map(reasoningEffort => ({ reasoningEffort, description: '' }));
export type RecordedCalls = (thread: string, calls: McpCall[], signal: AbortSignal) => Promise<void>;
export function replayTransport(home: string, version: string, fixture: unknown, tools?: RecordedCalls, identity?: {
  index: number; signedOut?: boolean; save?: (index: number, signedOut: boolean) => void;
}): Transport {
  const { turns } = transcript.parse(fixture);
  let receive: (message: unknown) => void;
  let account: 'chatgpt' | 'apiKey' | null = identity?.signedOut ? null : 'chatgpt';
  function select(index: number, signedOut: boolean) {
    if (!identity) return;
    identity.save?.(index, signedOut);
    identity.index = index;
    identity.signedOut = signedOut;
  }
  const preferences = recordedPreferences(() => account === 'chatgpt' ? identity?.index : undefined);
  let installed = false;
  const spent = new Map<string, number>();
  const workflows = new Set<string>();
  /** Threads opened with computer use: only they, and no thread at all, see the plugin's server. */
  const computer = new Set<string>();
  const pending = new Map<string, NodeJS.Timeout[]>();
  const requests = new Map<string, AbortController>();
  function stop(id: string) {
    requests.get(id)?.abort();
    requests.delete(id);
    for (const timer of pending.get(id) ?? []) clearTimeout(timer);
    pending.delete(id);
  }
  return {
    recordedNotes: preferences.preview,
    start(listener) { receive = listener; },
    send(message) {
      const request = z.object({ method: z.string(), id: z.number(), params: z.record(z.string(), z.unknown()).default({}) }).safeParse(message);
      if (!request.success) return;
      const { method, id, params } = request.data;
      const respond = (result: unknown) => queueMicrotask(() => receive({ id, result }));
      switch (method) {
        case 'initialize': return respond({ userAgent: 'flow/' + version + ' (replay)', codexHome: home });
        case 'account/read': return respond(identity && account === 'chatgpt'
          ? { account: { type: account, planType: 'plus' }, userId: 'synthetic-owner-' + identity.index }
          : { account: account ? { type: account } : null });
        case 'account/login/start':
          if (identity && !account) select(1 - identity.index, false);
          account = params.type === 'apiKey' ? 'apiKey' : 'chatgpt';
          return respond({ type: 'apiKey' });
        case 'account/logout': select(identity?.index ?? 0, true); preferences.logout(); account = null; return respond({});
        case 'memory/reset': preferences.reset(); return respond({});
        case 'thread/memoryMode/set': preferences.toggle(String(params.threadId), params.mode === 'enabled'); return respond({});
        case 'thread/memory/read': return respond({ summary: null });
        case 'thread/unsubscribe': workflows.delete(String(params.threadId)); preferences.finish(String(params.threadId)); return respond({ status: 'unsubscribed' });
        case 'plugin/installed': return respond({ marketplaces: [{
          name: 'openai-bundled', path: marketplaceFile(home),
          plugins: [{ id: 'computer-use@openai-bundled', name: 'computer-use', installed, enabled: installed,
            source: { type: 'local', path: join(marketplaceRoot(home), 'plugins/computer-use') },
            installPolicy: 'AVAILABLE', availability: 'AVAILABLE' }],
        }] });
        case 'marketplace/add': return respond({ marketplaceName: 'openai-bundled', installedRoot: marketplaceRoot(home) });
        case 'plugin/install': installed = true; return respond({ authPolicy: 'ON_INSTALL' });
        case 'mcpServerStatus/list': return respond({ data: installed && (params.threadId === undefined || computer.has(String(params.threadId))) ? [{
          name: 'computer-use', pluginId: 'computer-use@openai-bundled', runtimeStatus: 'connected', tools: { get_app_state: {} },
        }] : [] });
        case 'model/list': return respond({ data: [
          { id: 'replay-standard', displayName: 'Запись · обычная', hidden: false, isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: efforts('low', 'medium', 'high') },
          { id: 'replay-deep', displayName: 'Запись · подробная', hidden: false, isDefault: false, defaultReasoningEffort: 'high', supportedReasoningEfforts: efforts('medium', 'high', 'xhigh') },
        ] });
        case 'skills/list': return respond({ data: [{ skills: [] }] });
        case 'thread/resume':
        case 'thread/start': {
          const id = method === 'thread/resume' ? String(params.threadId) : randomUUID();
          preferences.start(id, method === 'thread/resume' ? { ...params, ephemeral: false } : params);
          if (params.developerInstructions) workflows.add(id);
          const options = z.looseObject({ config: z.looseObject({ 'features.computer_use': z.boolean().optional() }).default({}) }).parse(params);
          if (options.config['features.computer_use'] === true) computer.add(id);
          const { config } = z.looseObject({ config: z.looseObject({ default_permissions: z.string().optional(),
            permissions: z.record(z.string(), z.object({ filesystem: z.record(z.string(), z.union([z.string(), z.record(z.string(), z.string())])) })).optional() }).default({}) }).parse(params);
          const active = config.default_permissions, rules = active && config.permissions?.[active]?.filesystem[':workspace_roots'];
          return respond({ thread: { id }, model: params.model ?? 'replay', cwd: params.cwd, ...(active && { activePermissionProfile: { id: active } }),
            sandbox: params.sandbox === 'workspace-write' || (typeof rules === 'object' && rules['.'] === 'write') ? { type: 'workspaceWrite', networkAccess: false, writableRoots: [] } :
              { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never' });
        }
        case 'turn/start': {
          const { threadId, input } = z.object({
            threadId: z.string(), input: z.tuple([z.object({ text: z.string() })])
              .rest(z.object({ type: z.literal('skill'), name: z.string(), path: z.string() })),
          }).parse(params);
          const turnId = randomUUID();
          respond({ turn: { id: turnId, status: 'inProgress' } });
          const raw = input[0]?.text ?? '';
          const marker = workflows.has(threadId) ? raw.lastIndexOf(memoryLabel) : -1;
          const prompt = marker === -1 ? raw : raw.slice(0, marker);
          const context = marker === -1 ? [] : memoryPacket.parse(JSON.parse(raw.slice(marker + memoryLabel.length)));
          const recorded = turns.find(turn => turn.input === prompt ||
            !turn.calls?.length && ['\n\nУборка памяти (данные) ', '\n\nИтоги прогона (данные) ', '\n\nИзменения для ревью (данные) ', '\n\nЗамечание к предыдущей версии (данные) ', '\n\nСообщение процесса (данные) ']
              .some(label => prompt.startsWith(turn.input + label)));
          if (recorded?.calls?.length || recorded?.memory?.action === 'external') preferences.external(threadId);
          const timers = (recorded?.comments ?? []).map(comment => setTimeout(() => {
            if (!pending.has(turnId)) return;
            receive({ method: 'item/completed', params: {
              threadId, turnId, item: { type: 'agentMessage', phase: 'commentary', text: comment.text },
            } });
          }, comment.at));
          async function finish() {
            const calls = recorded?.calls;
            let success = !!recorded;
            if (calls?.length) {
              const controller = new AbortController();
              requests.set(turnId, controller);
              try {
                if (!tools) throw new Error('No fixture tools');
                await tools(threadId, calls, controller.signal);
              } catch { success = false; }
            }
            if (!pending.has(turnId)) return;
            stop(turnId);
            if (recorded && success) receive({ method: 'item/completed', params: {
              threadId, turnId, item: { type: 'agentMessage', phase: 'final_answer', text: preferences.answer(threadId,
                recorded.withSkill && input.some(item => 'name' in item && item.name === recorded.withSkill!.name)
                  ? recorded.withSkill.answer : recorded.withNote && context.some(note => note.text === recorded.withNote!.text)
                  ? recorded.withNote.answer : recorded.answer, recorded.memory) },
            } });
            const totalTokens = (spent.get(threadId) ?? 8_200) + 1_300;
            spent.set(threadId, totalTokens);
            receive({ method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage: { last: { totalTokens }, modelContextWindow: 200_000 } } });
            receive({ method: 'turn/completed', params: {
              threadId, turn: { id: turnId, status: success ? 'completed' : 'failed' },
            } });
          }
          timers.push(setTimeout(() => { void finish(); }, recorded?.duration ?? 150));
          pending.set(turnId, timers);
          return;
        }
        case 'turn/interrupt': {
          const { threadId, turnId } = z.object({ threadId: z.string(), turnId: z.string() }).parse(params);
          stop(turnId);
          receive({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'interrupted' } } });
          return respond({});
        }
        default: return respond({});
      }
    },
    async close() { for (const key of pending.keys()) stop(key); },
  };
}
