import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { credentialLiteral, summaryGraph } from '@flow/shared';
import { builtinProfiles, parseMaterial, readLayer, resolveLayers, teamFingerprint, teamSnapshot } from '../src/layers.js';

const roots: string[] = [];
function make() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'flow-levels-'));
  roots.push(root);
  return root;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it('resolves four levels, distinguishes projects and refuses equal ranks', () => {
  const role = (kind: 'team' | 'repo' | 'user', key = 'billing-api') => {
    const root = make();
    mkdirSync(join(root, 'agents'));
    writeFileSync(join(root, 'agents/reviewer.md'), '---\nname: reviewer\n---\n' + kind);
    const layer = readLayer(root, kind === 'user' ? { kind } : { kind, key }, credentialLiteral);
    expect(layer.errors).toEqual([]);
    return layer.items;
  };
  const input = [...builtinProfiles(), ...role('team', 'shared'), ...role('user'), ...role('repo')];
  const winner = (project = 'billing-api') => resolveLayers(input, project).items.find(item => item.info.name === 'reviewer');
  expect(winner('other')?.info.origin.kind).toBe('user');
  for (const kind of ['repo', 'user', 'team', 'built-in']) {
    expect(winner()?.info.origin.kind).toBe(kind);
    input.pop();
  }
  const conflict = resolveLayers([...builtinProfiles(), ...role('team', 'shared'), ...role('team', 'examples')]);
  expect(conflict.errors).toHaveLength(2);
  expect(conflict.items.some(item => item.info.name === 'reviewer')).toBe(false);
});

it('restricts repository files and never interprets settings, sibling projects or linked contents', () => {
  const root = make();
  const role = { kind: 'repo', key: 'shipping-api' } as const;
  for (const name of ['permissions.toml', 'flow.db', 'auth.json', 'AGENTS.md', 'connectors']) writeFileSync(join(root, name), 'rejected');
  mkdirSync(join(root, 'agents'));
  symlinkSync(join(root, 'AGENTS.md'), join(root, 'agents/reviewer.md'));
  mkdirSync(join(root, 'workflows'));
  writeFileSync(join(root, 'workflows/demo.json'), JSON.stringify(summaryGraph('demo', 'other', 'billing')));
  const results = readLayer(root, role, credentialLiteral);
  expect(results.errors).toHaveLength(7);
  expect(results.items).toEqual([]);
  const files = [{ path: 'mcp/docs.toml', text: '[mcp_servers.docs]\ncommand="flow-search"\n[mcp_servers.docs.flow]\nprojects=["other"]', directory: false }];
  expect(() => parseMaterial(role, files, credentialLiteral)).toThrow();
});

it('pins checked package copies and refuses tampered backups or linked files', () => {
  const home = make(), files = [{ path: 'agents/reviewer.md', text: 'Test', directory: false }];
  mkdirSync(join(home, 'backups'));
  const digest = teamFingerprint(files);
  expect(teamSnapshot(home, digest, files)).toEqual(files);
  writeFileSync(join(home, 'backups/package-' + digest + '.json'), '[]');
  expect(() => teamSnapshot(home, digest)).toThrow();
  expect(() => teamSnapshot(home, digest, files)).toThrow();
  const link = join(home, 'backups/package-' + teamFingerprint([]) + '.json');
  symlinkSync(join(home, 'backups/package-' + digest + '.json'), link);
  expect(() => teamSnapshot(home, teamFingerprint([]))).toThrow();
});

it('requires review of nested executable attachments and rejects bidirectional control text', async () => {
  const { scriptedSkill } = await import('../src/layers.js');
  const root = make();
  for (const [path, value] of [['assets/check.sh', 'exit 0'], ['references/Scripts/help.md', 'Demo'],
    ['assets/data.txt', '#!/bin/sh'], ['references/note.md', 'Demo\u202e!']] as const) {
    const base = join(root, 'skills/demo');
    rmSync(base, { recursive: true, force: true });
    mkdirSync(join(base, path.split('/').slice(0, -1).join('/')), { recursive: true });
    writeFileSync(join(base, 'SKILL.md'), '---\nname: demo\ndescription: Test\n---\nDemo.');
    writeFileSync(join(base, path), value);
    const layer = readLayer(root, { kind: 'user' }, credentialLiteral);
    if (path.endsWith('note.md')) expect(layer.errors).toHaveLength(1);
    else expect(scriptedSkill(layer.items[0]!.files)).toBe(true);
  }
});
