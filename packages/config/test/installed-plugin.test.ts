import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { samePluginTree } from '../src/installed-plugin.js';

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
