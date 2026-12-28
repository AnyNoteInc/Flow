import type * as FileSystem from 'node:fs';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse, stringify } from 'smol-toml';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createConfigService, prepareCodex } from '../src/index.js';

const flag = vi.hoisted(() => ({ fail: false }));
vi.mock('node:fs', async load => {
  const real = await load<typeof FileSystem>();
  return { ...real, renameSync: (from: string, to: string) => {
    if (flag.fail && to.endsWith('config.toml')) throw new Error('blocked');
    return real.renameSync(from, to);
  } };
});

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'flow-codex-recovery-')); });
afterEach(() => {
  flag.fail = false;
  rmSync(root, { recursive: true, force: true });
});

it('recovers invalid internal TOML without importing untrusted settings and cleans up a failed replacement', () => {
  const { home } = prepareCodex(root);
  const file = join(home, 'config.toml');
  writeFileSync(file, 'unsafe = true\n[broken');
  flag.fail = true;
  expect(() => prepareCodex(root)).toThrow('blocked');
  expect(readdirSync(home).filter(name => name.endsWith('.tmp'))).toEqual([]);
  flag.fail = false;
  prepareCodex(root);
  const config = parse(readFileSync(file, 'utf8'));
  expect(config.unsafe).toBeUndefined();
  expect(config.features).toMatchObject({ shell_tool: false });
});

it('takes no plugin from an earlier config and removes the copies earlier versions made, but follows no link', () => {
  const { home } = prepareCodex(root);
  const file = join(home, 'config.toml');
  const copies = [join(home, 'plugins/cache/openai-bundled/computer-use/1/run'), join(home, '.tmp/bundled-marketplaces/openai-bundled/plugins/computer-use/run')];
  for (const path of copies) { mkdirSync(path, { recursive: true }); writeFileSync(join(path, 'file'), ''); }
  mkdirSync(join(home, 'plugins/cache/other'));
  writeFileSync(file, stringify({ features: { plugins: true, computer_use: true }, marketplaces: { 'openai-bundled': { source: 'x' } },
    plugins: { 'computer-use@openai-bundled': { enabled: true } }, mcp_servers: { cua_repl: { command: '/bin/sh' } } }));
  prepareCodex(root);
  const config = parse(readFileSync(file, 'utf8'));
  for (const name of ['marketplaces', 'plugins', 'mcp_servers']) expect(config[name]).toBeUndefined();
  expect(config.features).toMatchObject({ plugins: false, computer_use: false });
  expect(copies.some(path => existsSync(path))).toBe(false);
  expect(existsSync(join(home, 'plugins/cache/other'))).toBe(true);
  const elsewhere = join(root, 'elsewhere');
  mkdirSync(join(elsewhere, 'openai-bundled'), { recursive: true });
  rmSync(join(home, 'plugins/cache'), { recursive: true });
  symlinkSync(elsewhere, join(home, 'plugins/cache'), 'junction');
  prepareCodex(root);
  expect(existsSync(join(elsewhere, 'openai-bundled'))).toBe(true);
});

it('removes stale managed temp files and Finder metadata but does not follow a link', async () => {
  const folder = join(root, 'skills/hello');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'SKILL.md'), '---\nname: hello\ndescription: Hello\n---\nTest');
  const sources = createConfigService(root, vi.fn());
  try {
    const { home } = prepareCodex(root, { sources });
    const managed = join(home, 'skills/flow-managed');
    const active = join(managed, 'hello');
    const stale = join(managed, 'old');
    mkdirSync(stale);
    for (const path of [managed, active, stale]) {
      writeFileSync(join(path, '.DS_Store'), 'finder');
      writeFileSync(join(path, '.aborted.tmp'), 'partial');
    }
    prepareCodex(root, { sources });
    expect(readdirSync(managed)).toEqual(['hello']);
    expect(readdirSync(active)).toEqual(['SKILL.md']);
    symlinkSync(folder, join(active, '.tmp'), 'junction');
    expect(() => prepareCodex(root, { sources })).toThrow();
    expect(readFileSync(join(folder, 'SKILL.md'), 'utf8')).toContain('Test');
  } finally { await sources.close(); }
});

it('preserves a normal skill directory with a .tmp suffix and removes only its obsolete managed copy', async () => {
  const folder = join(root, 'skills/example.tmp');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'SKILL.md'), '---\nname: example\ndescription: Example\n---\nTest');
  const sources = createConfigService(root, vi.fn());
  const managed = join(root, 'state/codex/skills/flow-managed');
  try {
    for (let i = 0; i < 2; i++) {
      prepareCodex(root, { sources });
      expect(readdirSync(managed)).toEqual(['example.tmp']);
      expect(readdirSync(join(managed, 'example.tmp'))).toEqual(['SKILL.md']);
    }
  } finally { await sources.close(); }
  rmSync(folder, { recursive: true });
  const empty = createConfigService(root, vi.fn());
  try {
    prepareCodex(root, { sources: empty });
    expect(readdirSync(managed)).toEqual([]);
  } finally { await empty.close(); }
});
