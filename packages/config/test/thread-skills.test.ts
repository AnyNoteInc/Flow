import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { recoverThreadSkills, stageThreadSkills } from '../src/thread-skills.js';

it('recovers only a sealed tree and preserves all files after the receipt or an attachment is replaced', () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'flow-recover-slot-'));
  const area = join(home, 'flow-threads');
  const inputs = [[{ path: 'skills/guide', directory: true, text: '' },
    { path: 'skills/guide/SKILL.md', directory: false, text: 'Check facts.' }]];
  try {
    stageThreadSkills(home, randomUUID(), inputs);
    expect(recoverThreadSkills(home)).toBe(true);
    expect(readdirSync(area)).toEqual([]);
    const first = randomUUID();
    const changed = stageThreadSkills(home, first, inputs);
    const receipt = join(area, first + '.sha256');
    writeFileSync(join(home, 'new'), 'Other file');
    renameSync(join(home, 'new'), receipt);
    expect(changed.close).toThrow();
    expect(readFileSync(receipt, 'utf8')).toBe('Other file');
    const extra = stageThreadSkills(home, randomUUID(), inputs);
    const guide = join(extra.home, 'skills/guide/SKILL.md');
    symlinkSync(receipt, join(extra.home, 'skills/guide/.DS_Store'));
    expect(extra.close).toThrow();
    expect(recoverThreadSkills(home)).toBe(false);
    expect(readFileSync(guide, 'utf8')).toBe('Check facts.');
    expect(readFileSync(receipt, 'utf8')).toBe('Other file');
  } finally { rmSync(home, { recursive: true, force: true }); }
});
