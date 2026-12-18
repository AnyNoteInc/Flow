import { z } from 'zod';

// An assertion about a recorded response, never an instruction from the chat.
// The transport retains only the fixture flag, not text, summaries or real files.
export const recordedMemory = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('remember'), remaining: z.int().min(0).max(100) }),
  z.strictObject({ action: z.literal('recall'), answer: z.string().min(1).max(500) }),
  z.strictObject({ action: z.literal('external'), source: z.enum(['mcp', 'web']) }),
]);
type Memory = z.infer<typeof recordedMemory>;
const policy = z.object({
  'features.memories': z.boolean(),
  'memories.use_memories': z.boolean(),
  'memories.generate_memories': z.boolean(),
  'memories.disable_on_external_context': z.literal(true),
  'memories.min_rate_limit_remaining_percent': z.int().min(0).max(100),
});
export function recordedPreferences(owner: () => number | undefined) {
  const remembered = new Set<number>();
  const threads = new Map<string, {
    user: number; minimum: number; recalled: boolean; candidate: boolean; external: boolean; enabled: boolean;
  }>();
  function current(id: string) {
    const state = threads.get(id);
    return state?.user === owner() ? state : undefined;
  }
  return {
    start(id: string, params: Record<string, unknown>) {
      const config = policy.safeParse(params.config);
      const user = owner();
      if (user === undefined || !config.success || params.ephemeral !== false || params.developerInstructions !== undefined) return;
      const allowed = config.data['features.memories'] && config.data['memories.use_memories'];
      threads.set(id, { user, minimum: config.data['memories.min_rate_limit_remaining_percent'],
        recalled: allowed && remembered.has(user), enabled: false, candidate: false, external: false });
    },
    toggle(id: string, enabled: boolean) {
      const state = current(id);
      if (!state) return;
      state.enabled = enabled;
      if (!enabled) state.candidate = false;
    },
    external(id: string) {
      const state = current(id);
      if (state) state.external = true;
    },
    answer(id: string, text: string, memory?: Memory) {
      const state = current(id);
      if (!state?.enabled || state.external) return text;
      if (memory?.action === 'remember') state.candidate = memory.remaining >= state.minimum;
      return memory?.action === 'recall' && state.recalled ? memory.answer : text;
    },
    finish(id: string) {
      const state = current(id);
      if (state?.enabled && !state.external && state.candidate) remembered.add(state.user);
      threads.delete(id);
    },
    preview() {
      const user = owner();
      return user !== undefined && remembered.has(user) ? ['Показывай суммы в рублях'] : [];
    },
    logout() { threads.clear(); },
    reset() {
      threads.clear();
      const user = owner();
      if (user !== undefined) remembered.delete(user);
    },
  };
}
