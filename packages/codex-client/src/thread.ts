import { realpathSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { computerServer, deniedApps, type RolePreset, type ThreadMemory } from '@flow/shared';
import { CodexError, type RpcClient } from './rpc.js';

export type OutputField = { type: 'string'; enum?: string[] } | { type: 'boolean' } | {
  type: 'array';
  items: { type: 'object'; properties: Record<string, { type: 'string' }>; required: string[]; additionalProperties: false };
};
export interface WorkflowProfile {
  // Without a model Codex takes its own default.
  model?: string; developerInstructions: string; effort?: RolePreset['effort'];
  skills?: { name: string; path: string; digest: string }[];
  // A sealed thread loads instructions only from this folder (CODEX_HOME),
  // never an AGENTS.md found next to or above its working folder.
  instructionRoot?: string;
  // Process memory (S6-14): only in the process CODEX_HOME. It also learns from
  // threads with external text, as the user decided for question 3.
  memory?: boolean;
  // S6-17.3d2: a live developer edits its worktree and a reviewer reads it, both with the shell
  // tool inside the Codex sandbox and without network. Every other process thread stays read-only and shell-less.
  access?: 'write' | 'read';
  // S6-15: what that thread may read and write, by path (code-access.ts). Without it the built-in modes read the whole disk.
  files?: { profile: string; rules: Record<string, string | Record<string, string>>; environment?: Record<string, string> };
  // The clone a run's worktree belongs to: Codex decides about trust by it (S6-15).
  repository?: string;
  // The final answer of a live thread is JSON of this shape; a recorded one answers as it was recorded.
  output?: Record<string, OutputField>;
  // S6-18: explicit computer use only, no shell, read-only, an empty folder.
  computer?: true;
  // S7-13: the bundle ids of the running build, denied to computer use. Without a valid one both ids Flow may run under.
  ownApps?: readonly string[];
  // One sensitive turn. No saved transcript or memory. Only the Flow profile may supply instructions.
  ephemeral?: true;
}
function within(root: string, path: string) {
  try {
    const step = relative(realpathSync(root), realpathSync(path));
    return !!step && !step.startsWith('..') && !isAbsolute(step);
  } catch { return false; }
}
// S7-11: 'code' is a chat session in a branch of the person's own repository. Like a process's developer it
// edits its working copy with the shell inside the sandbox and without network; like a chat it is resumed. It has no memory.
export type ThreadKind = 'chat' | 'workflow' | 'smoke' | 'code';

export async function setThreadMemory(rpc: RpcClient, threadId: string, enabled: boolean) {
  await rpc.call('thread/memoryMode/set', { threadId, mode: enabled ? 'enabled' : 'disabled' }, 5000);
  if (!enabled) await ensureNoSummary(rpc, threadId);
}

async function ensureNoSummary(rpc: RpcClient, threadId: string) {
  const { summary } = await rpc.call('thread/memory/read', { threadId }, 5000);
  // For an earlier session this means a new thread, not a session that fails forever.
  if (summary !== null) throw new CodexError('failed', true);
}

async function assertNoComputer(rpc: RpcClient, threadId: string) {
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const { data, nextCursor } = await rpc.call('mcpServerStatus/list', { threadId, ...(cursor && { cursor }) }, 8000);
    if (data.some(computerServer)) throw new CodexError('unauthorized');
    if (!nextCursor) return;
    cursor = nextCursor;
  }
  throw new CodexError('unauthorized');
}

// A workflow may never inherit the user's chat setting. Apply overrides before
// loading context, then explicitly disable learning before admitting any turn.
export async function openThread(rpc: RpcClient, cwd: string, kind: ThreadKind,
  memory?: ThreadMemory, profile?: WorkflowProfile, resume?: string) {
  const smoke = kind === 'smoke';
  const code = kind === 'code';
  // A thread that works on code: a process's or a branch session's.
  const worker = kind === 'workflow' || code;
  if (code && (!profile?.access || !profile.files || profile.ephemeral || profile.computer || profile.memory || profile.skills?.length))
    throw new CodexError('unauthorized');
  const enabled = kind === 'chat' ? memory?.enabled === true : kind === 'workflow' && profile?.memory === true;
  const ephemeral = smoke || (kind === 'workflow' && profile?.ephemeral === true);
  if (ephemeral && (enabled || profile?.access || profile?.skills?.length)) throw new CodexError('unauthorized');
  const external = kind === 'workflow' && enabled;
  const files = worker && profile?.access ? profile.files : undefined;
  if (resume && kind !== 'chat' && !code) throw new CodexError('unauthorized');
  const computer = kind === 'workflow' && profile?.computer === true && !profile.access;
  const config = {
    ...(files && { default_permissions: files.profile, permissions: { [files.profile]: { filesystem: files.rules } } }),
    // A repository may carry .codex/config.toml with programs to start as MCP servers. Codex reads it only
    // in a trusted project, and it trusts by itself every folder it may write to (S6-15).
    ...(worker ? { projects: Object.fromEntries([cwd, realpathSync(cwd), ...profile?.repository ? [profile.repository, realpathSync(profile.repository)] : []]
      .map(path => [path, { trust_level: 'untrusted' }])) } : {}),
    ...(worker && profile?.effort ? { model_reasoning_effort: profile.effort } : {}),
    'sandbox_workspace_write.network_access': false,
    'web_search': 'disabled', 'features.apps': false, 'features.shell_tool': worker && !!profile?.access,
    'features.unified_exec': false, 'features.hooks': false,
    // The profile starts agents' shells with an empty environment. A thread that works on code gets
    // PATH alone, to run the repository's own tools (S6-17.7).
    ...(worker && profile?.access && process.env.PATH ? { 'shell_environment_policy.set': { PATH: process.env.PATH, ...files?.environment } } : {}),
    'features.computer_use': computer,
    'features.plugins': computer,
    // S7-13: the profile denies Flow too; a thread with computer use says it again, in case its profile was changed.
    ...(computer && { 'computer_use.macos.bundle_ids': Object.fromEntries(deniedApps(profile.ownApps).map(id => [id, 'deny'])) }),
    'features.memories': enabled,
    'memories.use_memories': enabled,
    'memories.generate_memories': enabled,
    'memories.disable_on_external_context': !external,
    'memories.min_rate_limit_remaining_percent': memory?.minimumRemaining ?? 30,
  };
  const result = resume ? await rpc.call('thread/resume', {
    // A resumed thread gets its permissions again: those of its working copy, or reading only.
    threadId: resume, excludeTurns: true, cwd, ...(!files && { sandbox: 'read-only' as const }), approvalPolicy: 'never', config,
    ...(profile && { developerInstructions: profile.developerInstructions }),
  }) : await rpc.call('thread/start', {
    ...((kind === 'chat' || code) && profile ? { developerInstructions: profile.developerInstructions } : {}),
    ...(kind === 'workflow' && profile ? { ...(profile.model && { model: profile.model }), developerInstructions: profile.developerInstructions } : {}),
    cwd, ...(!files && { sandbox: worker && profile?.access === 'write' ? 'workspace-write' as const : 'read-only' as const }),
    approvalPolicy: 'never', ephemeral, config,
  });
  if (resume && result.thread.id !== resume) throw new CodexError('failed');
  const threadId = result.thread.id;
  try {
    const write = worker && profile?.access === 'write';
    // A writing thread may write only inside its worktree and the folder its profile names; every other thread reads only.
    const extra = Object.entries(files?.rules ?? {}).flatMap(([path, access]) => access === 'write' ? [path] : []);
    if (realpathSync(result.cwd) !== realpathSync(cwd) || (profile?.model && result.model !== profile.model) ||
        (result.sandbox.type === 'workspaceWrite') !== write || (files && result.activePermissionProfile?.id !== files.profile) ||
        (result.sandbox.type === 'workspaceWrite' && !result.sandbox.writableRoots.every(path => path === result.cwd || extra.includes(path) || within(cwd, path))) ||
        (ephemeral && result.instructionSources.some(path => smoke || !profile?.instructionRoot ||
          relative(realpathSync(profile.instructionRoot), realpathSync(path)) !== 'AGENTS.md')) ||
        (profile?.instructionRoot && !result.instructionSources.every(path => within(profile.instructionRoot!, path))))
      throw new CodexError('failed');
    // S7-13: only a thread whose profile asks for computer use has it. The thread's own config turns the plugins off;
    // the servers Codex started for the thread show whether it did: a process thread in state/codex may see plugins.
    if (!computer) await assertNoComputer(rpc, threadId);
    // Ephemeral threads reject all metadata writes, including memoryMode/set.
    if (ephemeral) await ensureNoSummary(rpc, threadId);
    else await setThreadMemory(rpc, threadId, enabled);
    return { threadId, instructionSources: result.instructionSources };
  } catch (error) {
    await rpc.call('thread/unsubscribe', { threadId }, 2500).catch(() => {});
    throw error;
  }
}
