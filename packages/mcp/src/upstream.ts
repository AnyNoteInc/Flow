import { ToolRefusal } from './authority.js';
import { randomUUID } from 'node:crypto';
import { upstreamCheck, upstreamFrame, upstreamReply, type UpstreamAnswer, type UpstreamRequest } from '@flow/shared';

export function upstreamClient(post: (frame: unknown) => void) {
  const pending = new Map<string, (answer?: UpstreamAnswer) => void>();
  const checks = new Map<string, () => void>();
  let closed = false;
  function request(input: UpstreamRequest, signal: AbortSignal, check: () => void) {
    if (closed || signal.aborted || pending.size >= 8) return Promise.reject(new Error('Unavailable'));
    const id = randomUUID();
    const frame = upstreamFrame.parse({ id, type: 'upstream', request: input });
    return new Promise<UpstreamAnswer>((resolve, reject) => {
      let confirmed = false;
      let refusal: ToolRefusal | undefined;
      const timer = setTimeout(abort, 7500);
      function abort() {
        try { post({ id, type: 'abort' }); } catch { /* Already stopped. */ }
        finish();
      }
      function finish(answer?: UpstreamAnswer) {
        if (!pending.delete(id)) return;
        signal.removeEventListener('abort', abort);
        clearTimeout(timer);
        checks.delete(id);
        if (refusal) reject(refusal);
        else if (!answer || answer.type === 'unavailable' || (input.action && !confirmed)) reject(new Error('Peer unavailable'));
        else resolve(answer);
      }
      pending.set(id, finish);
      if (input.action) checks.set(id, () => {
        try {
          signal.throwIfAborted();
          check();
          confirmed = true;
          post({ id, type: 'confirmed' });
        } catch (error) {
          if (error instanceof ToolRefusal) refusal = error;
          abort();
        }
      });
      signal.addEventListener('abort', abort, { once: true });
      try { post(frame); } catch { finish(); }
    });
  }
  function receive(raw: unknown) {
    const confirm = upstreamCheck.safeParse(raw);
    if (confirm.success) {
      const check = checks.get(confirm.data.id);
      checks.delete(confirm.data.id);
      check?.();
      return true;
    }
    const result = upstreamReply.safeParse(raw);
    if (!result.success) return false;
    pending.get(result.data.id)?.(result.data.answer);
    return true;
  }
  function close() {
    closed = true;
    for (const finish of pending.values()) finish();
  }
  return { request, receive, close };
}
