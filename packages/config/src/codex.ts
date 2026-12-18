import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stringify } from 'smol-toml';

// All app-server paths belong to Flow. Keep the user profile, chat cwd and scratch
// files separate from the user's Codex installation and repositories.
export function prepareCodex(home: string) {
  const state = join(home, 'state');
  const codex = join(state, 'codex');
  const profile = join(state, 'codex-profile');
  const cwd = join(home, 'workspace', 'chat');
  for (const path of [home, state, codex, profile, join(profile, 'tmp'), join(home, 'workspace'), cwd]) {
    mkdirSync(path, { mode: 0o700, recursive: true });
    if (!lstatSync(path).isDirectory()) throw new Error('Небезопасный путь к папке Codex.');
  }
  const settings = stringify({
    cli_auth_credentials_store: 'keyring',
    mcp_oauth_credentials_store: 'keyring',
    check_for_update_on_startup: false,
    approval_policy: 'never',
    sandbox_mode: 'read-only',
    project_doc_max_bytes: 0,
    web_search: 'disabled',
    features: {
      shell_tool: false, unified_exec: false, shell_snapshot: false, hooks: false,
      external_agent_memory_import: false, apps: false, memories: false,
    },
    analytics: { enabled: false },
  });
  const temp = join(codex, '.' + randomUUID() + '.tmp');
  writeFileSync(temp, settings, { flag: 'wx', mode: 0o600 });
  renameSync(temp, join(codex, 'config.toml'));
  return { home: codex, profile, cwd };
}
