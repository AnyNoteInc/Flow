import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { saveProfile, sourceDigest } from '../src/index.js';

it('will not adopt orphaned attachments, traverse a replacement or overwrite concurrent profile edits', () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'flow-profile-edit-'));
  const skill = { name: 'checklist', kind: 'skill' as const, markdown: '---\nname: checklist\ndescription: Test\n---\nCheck.' };
  const agent = { name: 'reviewer', kind: 'profile' as const, markdown: '---\nname: reviewer\n---\nCheck.' };
  const root = join(home, 'skills/checklist');
  try {
    mkdirSync(root, { recursive: true });
    mkdirSync(join(home, 'agents'));
    expect(() => saveProfile(home, skill, null, () => false, vi.fn())).toThrow();
    symlinkSync(join(home, 'agents'), join(root, 'scripts'));
    expect(() => saveProfile(home, skill, null, () => false, vi.fn())).toThrow();
    expect(existsSync(join(root, 'SKILL.md'))).toBe(false);
    saveProfile(home, agent, null, () => false, vi.fn());
    let calls = 0;
    const edit = { ...agent, markdown: agent.markdown + 'Changed' };
    const file = join(home, 'agents/reviewer.md');
    expect(() => saveProfile(home, edit, sourceDigest(agent.markdown), () => false, () => {
      if (++calls === 2) writeFileSync(file, 'Concurrent change');
    })).toThrow();
    expect(readFileSync(file, 'utf8')).toEqual('Concurrent change');
    expect(() => saveProfile(home, { ...agent, name: '../outside' }, null, () => false, vi.fn())).toThrow();
    expect(() => saveProfile(home, agent, null, () => true, vi.fn())).toThrow();
    rmSync(root, { recursive: true });
    saveProfile(home, skill, null, () => false, vi.fn());
    const foreign = join(home, 'elsewhere');
    mkdirSync(foreign);
    writeFileSync(join(foreign, 'SKILL.md'), skill.markdown);
    let count = 0;
    expect(() => saveProfile(home, { ...skill, markdown: skill.markdown + 'New' }, sourceDigest(skill.markdown), () => false, () => {
      if (++count !== 2) return;
      renameSync(root, join(home, 'previous'));
      symlinkSync(foreign, root);
    })).toThrow();
    expect(readFileSync(join(foreign, 'SKILL.md'), 'utf8')).toBe(skill.markdown);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

it('counts an edit once and refuses the 129th skill or role before writing', () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'flow-profile-bound-'));
  try {
    mkdirSync(join(home, 'agents'));
    const markdown = '---\nname: p0\n---\nDemo.';
    for (let i = 0; i < 128; i++) {
      writeFileSync(join(home, 'agents/p' + i + '.md'), markdown.replace('p0', 'p' + i));
      mkdirSync(join(home, 'skills/s' + i), { recursive: true });
    }
    saveProfile(home, { kind: 'profile', name: 'p0', markdown: markdown + 'Edit.' }, sourceDigest(markdown), () => false, vi.fn());
    expect(readFileSync(join(home, 'agents/p0.md'), 'utf8')).toBe(markdown + 'Edit.');
    for (const [kind, content] of [['profile', markdown.replace('p0', 'new')], ['skill', '---\nname: new\ndescription: Test\n---\nCheck.']] as const) {
      expect(() => saveProfile(home, { kind, name: 'new', markdown: content }, null, () => false, vi.fn())).toThrow('Directory full');
    }
    expect(existsSync(join(home, 'agents/new.md'))).toBe(false);
    expect(existsSync(join(home, 'skills/new'))).toBe(false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

it('validates the combined skill size before replacing any byte of the original', () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'flow-skill-size-'));
  const root = join(home, 'skills/notes');
  try {
    mkdirSync(join(root, 'assets'), { recursive: true });
    for (let i = 0; i < 8; i++) writeFileSync(join(root, 'assets', 'item' + i + '.txt'), 'x'.repeat(65500));
    const markdown = '---\nname: notes\ndescription: Notes\n---\nTest.';
    writeFileSync(join(root, 'SKILL.md'), markdown);
    expect(() => saveProfile(home, { kind: 'skill', name: 'notes', markdown: markdown + 'x'.repeat(400) },
      sourceDigest(markdown), () => false, vi.fn())).toThrow('Material exceeds limit');
    expect(readFileSync(join(root, 'SKILL.md'), 'utf8')).toBe(markdown);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
