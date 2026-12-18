import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { marketplaceFile, marketplaceRoot } from './computer.js';
import type { Transport } from './rpc.js';

export const transcript = z.strictObject({
  turns: z.array(z.strictObject({
    input: z.string(), answer: z.string().min(1),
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

export function replayTransport(home: string, version: string, fixture: unknown): Transport {
  const { turns } = transcript.parse(fixture);
  let receive: (message: unknown) => void;
  let account: 'chatgpt' | 'apiKey' | null = 'chatgpt';
  let installed = false;
  const pending = new Map<string, NodeJS.Timeout[]>();
  function stop(id: string) {
    for (const timer of pending.get(id) ?? []) clearTimeout(timer);
    pending.delete(id);
  }
  return {
    start(listener) { receive = listener; },
    send(message) {
      const request = z.object({ method: z.string(), id: z.number(), params: z.record(z.string(), z.unknown()) }).safeParse(message);
      if (!request.success) return;
      const { method, id, params } = request.data;
      const respond = (result: unknown) => queueMicrotask(() => receive({ id, result }));
      switch (method) {
        case 'initialize': return respond({ userAgent: 'flow/' + version + ' (replay)', codexHome: home });
        case 'account/read': return respond({ account: account ? { type: account } : null });
        case 'account/login/start':
          account = params.type === 'apiKey' ? 'apiKey' : 'chatgpt';
          return respond({ type: 'apiKey' });
        case 'account/logout': account = null; return respond({});
        case 'thread/memory/read': return respond({ summary: null });
        case 'thread/unsubscribe': return respond({ status: 'unsubscribed' });
        case 'plugin/installed': return respond({ marketplaces: [{
          name: 'openai-bundled', path: marketplaceFile(home),
          plugins: [{ id: 'computer-use@openai-bundled', name: 'computer-use', installed, enabled: installed,
            source: { type: 'local', path: join(marketplaceRoot(home), 'plugins/computer-use') },
            installPolicy: 'AVAILABLE', availability: 'AVAILABLE' }],
        }] });
        case 'marketplace/add': return respond({ marketplaceName: 'openai-bundled', installedRoot: marketplaceRoot(home) });
        case 'plugin/install': installed = true; return respond({ authPolicy: 'ON_INSTALL' });
        case 'mcpServerStatus/list': return respond({ data: installed ? [{
          name: 'computer-use', pluginId: 'computer-use@openai-bundled', runtimeStatus: 'connected', tools: { test: {} },
        }] : [] });
        case 'skills/list': return respond({ data: [{ skills: [] }] });
        case 'thread/start': return respond({ thread: { id: randomUUID() }, model: params.model ?? 'replay', cwd: params.cwd,
          sandbox: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never' });
        case 'turn/start': {
          const { threadId, input } = z.object({
            threadId: z.string(), input: z.array(z.object({ text: z.string() })),
          }).parse(params);
          const turnId = randomUUID();
          respond({ turn: { id: turnId, status: 'inProgress' } });
          const recorded = turns.find(turn => turn.input === input[0]?.text ||
            input[0]?.text.startsWith(turn.input + '\n\nЗамечание к предыдущей версии (данные) '));
          const timers = (recorded?.comments ?? []).map(comment => setTimeout(() => {
            if (!pending.has(turnId)) return;
            receive({ method: 'item/completed', params: {
              threadId, turnId, item: { type: 'agentMessage', phase: 'commentary', text: comment.text },
            } });
          }, comment.at));
          timers.push(setTimeout(() => {
            stop(turnId);
            if (recorded) receive({ method: 'item/completed', params: {
              threadId, turnId, item: { type: 'agentMessage', phase: 'final_answer', text: recorded.answer },
            } });
            receive({ method: 'turn/completed', params: {
              threadId, turn: { id: turnId, status: recorded ? 'completed' : 'failed' },
            } });
          }, recorded?.duration ?? 150));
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
