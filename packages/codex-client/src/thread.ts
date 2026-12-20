import { realpathSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import type { RolePreset, ThreadMemory } from '@flow/shared';
import { CodexError, type RpcClient } from './rpc.js';

export interface WorkflowProfile {
  model: string; developerInstructions: string; effort?: RolePreset['effort'];
  skills?: { name: string; path: string; digest: string }[];
  // A sealed thread loads instructions only from this folder (CODEX_HOME),
  // never an AGENTS.md found next to or above its working folder.
  instructionRoot?: string;
  // Process memory (S6-14): only in the process CODEX_HOME. It also learns from
  // threads with external text, as the user decided for question 3.
  memory?: boolean;
}
function within(root: string, path: string) {
  try {
    const step = relative(realpathSync(root), realpathSync(path));
    return !!step && !step.startsWith('..') && !isAbsolute(step);
  } catch { return false; }
}
export type ThreadKind = 'chat' | 'workflow' | 'smoke';

export async function setThreadMemory(rpc: RpcClient, threadId: string, enabled: boolean) {
  await rpc.call('thread/memoryMode/set', { threadId, mode: enabled ? 'enabled' : 'disabled' }, 5000);
  if (!enabled) await ensureNoSummary(rpc, threadId);
}

async function ensureNoSummary(rpc: RpcClient, threadId: string) {
  const { summary } = await rpc.call('thread/memory/read', { threadId }, 5000);
  if (summary !== null) throw new CodexError('failed');
}

// A workflow may never inherit the user's chat setting. Apply overrides before
// loading context, then explicitly disable learning before admitting any turn.
export async function openThread(rpc: RpcClient, cwd: string, kind: ThreadKind,
  memory?: ThreadMemory, profile?: WorkflowProfile) {
  const smoke = kind === 'smoke';
  const enabled = kind === 'chat' ? memory?.enabled === true : kind === 'workflow' && profile?.memory === true;
  const external = kind === 'workflow' && enabled;
  const result = await rpc.call('thread/start', {
    ...(kind === 'workflow' && profile ? { model: profile.model, developerInstructions: profile.developerInstructions } : {}),
    cwd, sandbox: 'read-only', approvalPolicy: 'never', ephemeral: smoke,
    config: {
      ...(kind === 'workflow' && profile?.effort ? { model_reasoning_effort: profile.effort } : {}),
      'web_search': 'disabled', 'features.apps': false, 'features.shell_tool': false,
      'features.unified_exec': false, 'features.hooks': false, 'features.computer_use': false,
      'features.plugins': false,
      'features.memories': enabled,
      'memories.use_memories': enabled,
      'memories.generate_memories': enabled,
      'memories.disable_on_external_context': !external,
      'memories.min_rate_limit_remaining_percent': memory?.minimumRemaining ?? 30,
    },
  });
  const threadId = result.thread.id;
  try {
    if (realpathSync(result.cwd) !== realpathSync(cwd) || (profile && result.model !== profile.model) ||
        (smoke && result.instructionSources.length !== 0) ||
        (profile?.instructionRoot && !result.instructionSources.every(path => within(profile.instructionRoot!, path))))
      throw new CodexError('failed');
    // Ephemeral threads reject all metadata writes, including memoryMode/set.
    if (smoke) await ensureNoSummary(rpc, threadId);
    else await setThreadMemory(rpc, threadId, enabled);
    return { threadId, instructionSources: result.instructionSources };
  } catch (error) {
    await rpc.call('thread/unsubscribe', { threadId }, 2500).catch(() => {});
    throw error;
  }
}
