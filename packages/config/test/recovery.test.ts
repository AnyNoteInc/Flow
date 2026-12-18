import type * as FileSystem from 'node:fs';
import type * as Plugin from '../src/installed-plugin.js';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse, stringify } from 'smol-toml';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createConfigService, prepareCodex } from '../src/index.js';
import { catalogRoot } from '../src/installed-plugin.js';

const flag = vi.hoisted(() => ({ fail: false }));
vi.mock('node:fs', async load => {
  const real = await load<typeof FileSystem>();
  return { ...real, renameSync: (from: string, to: string) => {
    if (flag.fail && to.endsWith('config.toml')) throw new Error('blocked');
    return real.renameSync(from, to);
  } };
});
vi.mock('../src/installed-plugin.js', async load => ({
  ...await load<typeof Plugin>(), verifiedComputerPlugin: () => 'computer-use',
}));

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

it('accepts only the canonical or lexical catalog of a profile under a linked parent', () => {
  const real = join(root, 'real');
  const alias = join(root, 'alias');
  mkdirSync(real);
  symlinkSync(real, alias, 'junction');
  const profile = join(alias, 'flow');
  const { home } = prepareCodex(profile);
  const file = join(home, 'config.toml');
  const expected = catalogRoot(realpathSync(home));
  for (const source of [catalogRoot(home), expected, join(real, 'other')]) {
    writeFileSync(file, stringify({ marketplaces: { 'openai-bundled': { source } },
      plugins: { 'computer-use@openai-bundled': { enabled: true } } }));
    prepareCodex(profile);
    const config = parse(readFileSync(file, 'utf8'));
    if (source.endsWith('other')) expect(config.marketplaces).toBeUndefined();
    else expect(config.marketplaces).toMatchObject({ 'openai-bundled': { source: expected } });
  }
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
