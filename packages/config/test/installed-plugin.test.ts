import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { desktopSignatureArgs, samePluginTree } from '../src/installed-plugin.js';

it('rejects modified, added and linked launch descriptors in a staged plugin or active cache', () => {
  const home = mkdtempSync(join(tmpdir(), 'flow-plugin-validation-'));
  const source = join(home, 'source');
  const cache = join(home, 'cache');
  const file = join(cache, 'descriptor', 'mcp.json');
  try {
    for (const folder of [source, cache]) {
      mkdirSync(join(folder, 'descriptor'), { recursive: true });
      writeFileSync(join(folder, 'descriptor', 'mcp.json'), 'original');
    }
    expect(samePluginTree(source, cache)).toBe(true);
    writeFileSync(file, 'modified');
    expect(samePluginTree(source, cache)).toBe(false);
    writeFileSync(file, 'original');
    writeFileSync(join(cache, 'extra.sh'), 'untrusted');
    expect(samePluginTree(source, cache)).toBe(false);
    rmSync(join(cache, 'extra.sh'));
    rmSync(join(cache, 'descriptor'), { recursive: true });
    symlinkSync(join(source, 'descriptor'), join(cache, 'descriptor'), 'junction');
    expect(samePluginTree(source, cache)).toBe(false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

it('enforces the external signing requirement for desktop catalogs and installed caches', () => {
  const args = desktopSignatureArgs('/Applications/ChatGPT.app');
  expect(args.slice(0, 3)).toEqual(['--verify', '--strict', '--test-requirement']);
  expect(args[3]).toMatch(/^=anchor apple generic and certificate leaf\[field\.1\.2\.840\.113635\.100\.6\.1\.13\] exists/);
  expect(args[3]).toContain('certificate leaf[subject.OU] = "2DC432GLL2" and identifier "com.openai.codex"');
  expect(args.at(-1)).toBe('/Applications/ChatGPT.app');
});
