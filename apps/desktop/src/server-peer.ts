import { randomUUID } from 'node:crypto';
import { correctRecipient, demoEndpoint, parseOperation, serverIntegrity, supportedTool } from '@flow/mcp';
import { secretRef, upstreamRequest, type ServerSnapshot, type UpstreamAction, type UpstreamRequest, type UpstreamAnswer } from '@flow/shared';
import { createRedactor, type Redactor } from '@flow/logging';
import type { Vault } from './secrets';
import type { Discovery } from './server-trust';

// The training environment never opens the operating system vault. The only
// resolvable example name has a disposable, per-call value and no real account.
export const trainingSecrets: Pick<Vault, 'resolve'> = {
  async resolve(input, allowed) {
    if (input !== '${secret:flow-demo}' || !allowed.has('flow-demo')) throw new Error('Unknown test credential');
    return randomUUID();
  },
};

export function serverPeer(
  post: (input: UpstreamRequest, signal: AbortSignal, check: () => void) => Promise<UpstreamAnswer>,
  redactor: Redactor, vault: Pick<Vault, 'resolve'>,
): Discovery {
  async function exchange(server: ServerSnapshot, signal: AbortSignal, check: () => void,
    allow: string[], action?: UpstreamAction) {
    check();
    signal.throwIfAborted();
    if (!demoEndpoint(server) || (action && !correctRecipient(server, action))) throw new Error('Unsupported server');
    const ref = server.credentials ?? server.environment[0]?.ref;
    const value = ref && await vault.resolve(secretRef.parse(ref), new Set([ref.slice(9, -1)]));
    if (ref && (typeof value !== 'string' || !value.length || value.includes('${secret:'))) throw new Error('Missing credential');
    const credential = typeof value === 'string' ? value : undefined;
    const local = createRedactor();
    if (credential) local.protect(credential);
    const unsafe = (value: unknown) => redactor.containsSecret(JSON.stringify(value)) || local.containsSecret(JSON.stringify(value));
    signal.throwIfAborted();
    check();
    if (action && (unsafe(action) || !allow.includes(action.name)))
      throw new Error('Forbidden operation');
    const reply = await post(upstreamRequest.parse({ server, allow, credential, action }), signal, check);
    signal.throwIfAborted();
    check();
    if (unsafe(reply)) throw new Error('Sensitive result');
    return reply;
  }
  return {
    integrity: serverIntegrity,
    async discover(server, signal, check) {
      const reply = await exchange(server, signal, check, []);
      if (reply.type !== 'inventory' || !reply.names.every(supportedTool)) throw new Error('Unexpected response');
      return reply.names;
    },
    async invoke(card, raw, signal, check) {
      const action = parseOperation(raw.name, raw.arguments);
      if (card.status !== 'approved' || !card.tools.includes(action.name)) throw new Error('No grant');
      const reply = await exchange(card.server, signal, check, card.tools, action);
      if (reply.type !== 'result') throw new Error('Unexpected response');
      return reply.data;
    },
  };
}
