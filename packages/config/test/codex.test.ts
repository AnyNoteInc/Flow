import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createConfigService, memoryFolder, memoryOwnership, prepareCodex, prepareCodexRuns, processMemoryFolder, smokeHome } from '../src/index.js';

let home: string;
let sources: ReturnType<typeof createConfigService>;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'flow-profile-')); });
afterEach(async () => {
  await sources?.close();
  rmSync(home, { recursive: true, force: true });
});

it('uses only verified skills and removes a managed copy as soon as it starts requiring trust', async () => {
  const source = join(home, 'skills/help');
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, 'SKILL.md'), '---\nname: help\ndescription: Help\ncommand: ignored\n---\nShow help');
  writeFileSync(join(source, 'ignored.txt'), 'private');
  sources = createConfigService(home, () => {});
  const paths = prepareCodex(home, { sources, memory: { memoryEnabled: true }, gatewayPort: 8123 });
  const copy = join(paths.home, 'skills/flow-managed/help/SKILL.md');
  const profile = parse(readFileSync(join(paths.home, 'config.toml'), 'utf8'));
  expect(profile).toMatchObject({
    features: { memories: true, shell_tool: false, view_image: false, multi_agent: false, goals: false },
    memories: { disable_on_external_context: true, min_rate_limit_remaining_percent: 30 },
    mcp_servers: { flow: { url: 'http://127.0.0.1:8123/mcp', bearer_token_env_var: 'FLOW_GATEWAY_TOKEN',
      default_tools_approval_mode: 'approve', env_http_headers: { 'x-flow-lease': 'FLOW_LEASE' } } },
    shell_environment_policy: { inherit: 'none', exclude: expect.arrayContaining(['FLOW_LEASE']) },
  });
  expect(readFileSync(copy, 'utf8')).toContain('Show help');
  expect(readFileSync(copy, 'utf8')).not.toContain('command');
  expect(existsSync(join(paths.home, 'skills/flow-managed/help/ignored.txt'))).toBe(false);
  mkdirSync(join(source, 'scripts'));
  await vi.waitFor(() => expect(sources.report().pending).toContain('skills/help/SKILL.md'), { timeout: 5000 });
  prepareCodex(home, { sources });
  expect(existsSync(copy)).toBe(false);
  expect(existsSync(join(source, 'SKILL.md'))).toBe(true);
});

it('isolates the smoke test from live instructions, credentials, MCP and memory', () => {
  sources = createConfigService(home, () => {});
  const live = prepareCodex(home, { sources, memory: { memoryEnabled: true } });
  const test = prepareCodex(smokeHome(home), { sources, gatewayPort: 1234, memory: { memoryEnabled: true }, smoke: true });
  expect(test.home).not.toBe(live.home);
  expect(existsSync(join(live.home, 'AGENTS.md'))).toBe(true);
  expect(existsSync(join(test.home, 'AGENTS.md'))).toBe(false);
  const data = parse(readFileSync(join(test.home, 'config.toml'), 'utf8'));
  expect(data).toMatchObject({ cli_auth_credentials_store: 'ephemeral', features: { memories: false, plugins: false, computer_use: false },
    memories: { generate_memories: false, use_memories: false, disable_on_external_context: true } });
  expect(data.mcp_servers).toBeUndefined();
});

it('rejects an unsafe profile path before changing external files', () => {
  sources = createConfigService(home, () => {});
  const link = join(home, 'state/codex/skills');
  symlinkSync(join(home, 'skills'), link, 'junction');
  expect(() => prepareCodex(home, { sources })).toThrow();
  expect(existsSync(join(home, 'skills/flow-managed'))).toBe(false);
});

it('binds the memory store to one account and declines missing or mismatched identities', () => {
  prepareCodex(home);
  const first = 'a'.repeat(64);
  const second = 'b'.repeat(64);
  expect(memoryOwnership(home, '')).toBe(false);
  expect(memoryOwnership(home, first, true)).toBe(true);
  expect(memoryOwnership(home, first)).toBe(true);
  expect(memoryOwnership(home, second, true)).toBe(false);
  expect(memoryOwnership(home, first)).toBe(true);
});

it('builds the process CODEX_HOME from the same sources, with memory on and without plugins', () => {
  writeFileSync(join(home, 'AGENTS.md'), 'Общие правила');
  mkdirSync(join(home, 'skills/help'), { recursive: true });
  writeFileSync(join(home, 'skills/help/SKILL.md'), '---\nname: help\ndescription: Help\n---\nShow help');
  sources = createConfigService(home, () => {});
  const chat = prepareCodex(home, { sources, memory: { memoryEnabled: false, memoryMinRemaining: 40 }, gatewayPort: 8123 });
  const runs = prepareCodexRuns(home, { sources, memory: { memoryEnabled: false, memoryMinRemaining: 40 }, gatewayPort: 8123 });
  expect(runs.home).toBe(join(home, 'state', 'codex-runs'));
  expect(runs.home).not.toBe(chat.home);
  const profile = parse(readFileSync(join(runs.home, 'config.toml'), 'utf8'));
  expect(profile).toMatchObject({
    cli_auth_credentials_store: 'keyring', sandbox_mode: 'read-only',
    features: { memories: true, plugins: false, computer_use: false, shell_tool: false },
    memories: { generate_memories: true, use_memories: true, disable_on_external_context: false, min_rate_limit_remaining_percent: 40 },
    mcp_servers: { flow: { url: 'http://127.0.0.1:8123/mcp' } },
  });
  expect(profile).not.toHaveProperty('plugins');
  // The chat keeps its own switch; turning chat memory off leaves processes alone and vice versa.
  expect(parse(readFileSync(join(chat.home, 'config.toml'), 'utf8'))).toMatchObject({
    features: { memories: false }, memories: { use_memories: false, disable_on_external_context: true },
  });
  expect(readFileSync(join(runs.home, 'AGENTS.md'), 'utf8')).toContain('Общие правила');
  expect(readFileSync(join(runs.home, 'skills/flow-managed/help/SKILL.md'), 'utf8')).toContain('Show help');
  expect(processMemoryFolder(home)).toBe(join(runs.home, 'memories_v2'));
  expect(memoryFolder(home).startsWith(chat.home + '/')).toBe(true);
  expect(() => prepareCodexRuns(home, { smoke: true })).toThrow();
});

it('opens the folder Codex writes its memory to, and an older one only while it is the only one', () => {
  mkdirSync(join(home, 'state/codex'), { recursive: true });
  const codex = realpathSync(join(home, 'state/codex'));
  mkdirSync(join(codex, 'memories'));
  expect(memoryFolder(realpathSync(home))).toBe(join(codex, 'memories'));
  mkdirSync(join(codex, 'memories_v2'));
  expect(memoryFolder(realpathSync(home))).toBe(join(codex, 'memories_v2'));
});

it('denies computer use the running build and both ids of Flow in both CODEX_HOMEs, also without a readable id', () => {
  sources = createConfigService(home, () => {});
  const read = (folder: string) => parse(readFileSync(join(folder, 'config.toml'), 'utf8')).computer_use;
  const chat = prepareCodex(home, { sources, ownApps: ['com.example.Flow'] });
  const runs = prepareCodexRuns(home, { sources, ownApps: ['com.example.Flow'] });
  // A build under another name: its own id, and the installed Flow and a development build all the same.
  for (const folder of [chat.home, runs.home])
    expect(read(folder)).toEqual({ macos: { bundle_ids: { 'com.example.Flow': 'deny', 'org.flow.desktop': 'deny', 'com.github.Electron': 'deny' } } });
  // No id, or one that is not a bundle id: both ids Flow may run under.
  for (const ownApps of [undefined, [], ['', 'not a bundle'], ['"] = 1']]) {
    prepareCodex(home, { sources, ownApps });
    prepareCodexRuns(home, { sources, ownApps });
    for (const folder of [chat.home, runs.home])
      expect(read(folder)).toEqual({ macos: { bundle_ids: { 'org.flow.desktop': 'deny', 'com.github.Electron': 'deny' } } });
  }
  const smoke = prepareCodex(smokeHome(home), { sources, smoke: true, ownApps: ['org.flow.desktop'] });
  expect(read(smoke.home)).toEqual({ macos: { bundle_ids: { 'org.flow.desktop': 'deny', 'com.github.Electron': 'deny' } } });
});
