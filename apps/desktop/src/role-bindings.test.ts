import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { prepareWorkspace } from '@flow/engine';
import { createRedactor } from '@flow/logging';
import { summaryGraph } from '@flow/shared';
import { createConfigService, threadSkills } from '@flow/config';
import { profileService } from './profiles';
import { teamPackages } from './team-packages';
import { mcpServers } from './mcp-servers';
import { roleBindings } from './role-bindings';
import { examples, localLocation } from './repositories';
import { projectWorkspaces } from './project-workspaces';
import { workflowTests } from './workflow-tests';
import { workflowCatalog } from './workflow-catalog';
import { memoryVault } from './secrets';
import { summaryFixture, testedProfiles } from './summary';

let db: Storage, home: string, profiles: ReturnType<typeof profileService>, binding: ReturnType<typeof roleBindings>;
const user = () => 'c'.repeat(64);
const redactor = createRedactor();
beforeEach(async () => {
  home = mkdtempSync(join(realpathSync(tmpdir()), 'flow-bound-'));
  await createConfigService(home, vi.fn()).close();
  db = await openStorage(home, { mode: 'replay', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  const teams = teamPackages(home, db, user, redactor, vi.fn(), vi.fn());
  profiles = profileService(home, db, user, teams, redactor, vi.fn());
  const servers = mcpServers({ home, db, redactor, teams, vault: memoryVault([], redactor), person: { home, env: {} }, owner: user, online: () => false,
    confirm: () => Promise.resolve(false), open: () => Promise.resolve(), changed: vi.fn() });
  binding = roleBindings(home, db, profiles, servers, redactor);
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

function review(name: string, project?: string, action: 'approve' | 'revoke' = 'approve') {
  const { path, revision, digest } = profiles.catalog(user(), project).entries.find(item => item.row.name === name)!.row;
  return profiles.decide({ generation: 0, action, project, ref: { path, revision, digest } });
}
it('isolates parallel repositories, keeps files fixed during the turn and revokes access to new actions', async () => {
  await prepareWorkspace(home, 'workspace');
  const projects = projectWorkspaces(home, db);
  const codex = join(home, 'state/codex');
  try {
    for (const { id, remote } of examples) {
      db.repos.save({ id, remote, enabled: true, perimeter: false, source: 'local', defaultBranch: 'main',
        links: {}, setup: 'pnpm install', test: 'pnpm test', agents: ['developer'], workflows: ['triage'] }, null, db.access.epoch());
      await projects.run(id, 1, () => true, async () => {});
      const root = join(home, localLocation(db.repos.get(id)!), '.flow');
      mkdirSync(join(root, 'skills/guide'), { recursive: true });
      writeFileSync(join(root, 'skills/guide/SKILL.md'), '---\nname: guide\ndescription: Short\n---\nOnly for ' + id);
      mkdirSync(join(root, 'agents'));
      writeFileSync(join(root, 'agents/developer.md'), '---\nname: developer\nskills: [guide]\n---\nПроверяй $guide.');
      review('developer', id);
    }
    let ready!: () => void;
    const both = new Promise<void>(resolve => { ready = resolve; });
    const roots = new Set<string>();
    await Promise.all(examples.map(({ id }) => {
      const run = randomUUID();
      return binding.withRole('developer', id, randomUUID(), 'Do work', { workflow: 'triage', run }, async value => {
        const tree = threadSkills(codex, value);
        roots.add(tree.home);
        if (roots.size === 2) ready();
        await both;
        expect(tree.requested).toHaveLength(1);
        expect(JSON.stringify(value)).not.toContain('Only for');
        const subject = { threadId: randomUUID(), session: randomUUID(), profileSlot: value.slot, account: user(),
          role: 'developer' as const, workflowId: 'triage', runId: run };
        expect(binding.live(subject)).toBe(true);
        if (id === 'catalog-api') {
          const root = join(home, localLocation(db.repos.get(id)!), '.flow');
          writeFileSync(join(root, 'skills/guide/SKILL.md'), '---\nname: guide\ndescription: New\n---\nNew rule.');
          expect(binding.resolve('developer', id, 'triage').revision).not.toBe(value.revision);
        } else review('developer', id, 'revoke');
        expect(readFileSync(tree.requested[0]!.path, 'utf8')).toContain('Only for ' + id);
        expect(binding.live(subject)).toBe(false);
      });
    }));
    expect(roots.size).toBe(2);
    expect(readdirSync(join(codex, 'flow-threads'))).toEqual([]);
  } finally { await projects.close(); }
});

it('invalidates a draft on a changed dependency or permission, retaining unrelated roles', () => {
  const catalog = workflowCatalog(home, db.graphs, redactor);
  const graph = summaryGraph('daily', 'billing-api', 'billing');
  const { revision, digest } = catalog.save({ graph, expected: null });
  const transcript = 'd'.repeat(64);
  const tests = workflowTests({ live: false, home, catalog, history: db.graphs, runtime: () => undefined, agent: vi.fn(), transcript, bindings: binding });
  const target = { id: graph.id, version: { revision, digest } };
  function pass() {
    const current = binding.configuration(graph);
    db.graphs.recordTest({ ...target, testId: randomUUID(), executionId: '1', ok: true, sent: 0, events: 3,
      finishedAt: new Date().toISOString(), fixture: summaryFixture(transcript).fixture, steps: graph.nodes.map(node => node.id),
      summary: 'Отчёт', channel: 'billing', profileRevision: current.revision, profiles: testedProfiles(graph, current.presets) });
    expect(tests.checked(target)).not.toBeNull();
  }
  pass();
  writeFileSync(join(home, 'agents/reviewer.md'), '---\nname: reviewer\n---\nReview');
  expect(tests.checked(target)).not.toBeNull();
  writeFileSync(join(home, 'AGENTS.md'), 'New common instructions');
  expect(tests.checked(target)).toBeNull();
  pass();
  db.permissions.set('analyst', 'memory_search', 'deny');
  expect(tests.checked(target)).toBeNull();
  writeFileSync(join(home, 'agents/analyst.md'), '---\nname: analyst\nmodel: fast\nskills: [guide]\n---\nCheck.');
  expect(review('analyst').note).toMatch(/guide/);
  expect(() => binding.configuration(graph)).toThrow('dependency');
  mkdirSync(join(home, 'skills/guide'));
  const guide = join(home, 'skills/guide/SKILL.md');
  writeFileSync(guide, '---\nname: guide\ndescription: A\n---\nCheck.');
  expect(binding.configuration(graph).presets.analyst.model).toBe('fast');
  pass();
  writeFileSync(guide, '---\nname: guide\ndescription: B\n---\nCheck again.');
  expect(tests.checked(target)).toBeNull();
  pass();
  review('analyst', undefined, 'revoke');
  expect(tests.checked(target)).toBeNull();
});

it('detects additional files without deleting material it did not create', async () => {
  const slot = randomUUID();
  const path = join(home, 'state/codex/flow-threads', slot, 'extra');
  await expect(binding.withRole('reviewer', 'billing-api', slot, '', {}, async profile => {
    expect(profile.sandbox).toBe('read-only');
    writeFileSync(path, 'Keep');
  })).rejects.toThrow('Unexpected');
  expect(readFileSync(path, 'utf8')).toBe('Keep');
  expect(profiles.catalog(user()).errors.some(item => item.path === 'state/codex/flow-threads')).toBe(true);
});

it('refuses to create a skill tree through a replacement of the original state directory', async () => {
  const foreign = mkdtempSync(join(realpathSync(tmpdir()), 'flow-foreign-'));
  const state = join(home, 'state');
  try {
    mkdirSync(join(foreign, 'codex'));
    renameSync(state, join(home, 'original'));
    symlinkSync(foreign, state);
    try {
      await expect(binding.withRole('analyst', 'billing-api', randomUUID(), '', {}, vi.fn())).rejects.toThrow();
      expect(readdirSync(join(foreign, 'codex'))).toEqual([]);
    } finally { rmSync(state); renameSync(join(home, 'original'), state); }
  } finally { rmSync(foreign, { recursive: true, force: true }); }
});

it('chooses one coherent profile at the start of the step and respects explicit node models', async () => {
  const { localSummary } = await import('./summary');
  const graph = summaryGraph('daily', 'billing-api', 'billing');
  const file = join(home, 'agents/analyst.md');
  const set = (model: string) => {
    writeFileSync(file, '---\nname: analyst\nmodel: ' + model + '\n---\nИнструкция ' + model);
    review('analyst');
  };
  const signal = new AbortController().signal;
  for (const model of ['default', 'fast']) {
    set('fast');
    const agent = graph.nodes[1]!;
    if (agent.type !== 'agent') throw new Error('No node');
    agent.parameters.model = model;
    const next = () => binding.configuration(graph);
    const calls: string[] = [];
    const summary = localSummary(binding.forGraph(async task => {
      calls.push(task.binding!.instructions, task.binding!.model, task.model);
      return { threadId: randomUUID(), report: 'ОК', model: task.model };
    }, graph), undefined, next().presets, () => next().presets);
    await summary.apply(graph.nodes[0]!, signal);
    set('detailed');
    await summary.apply(agent, signal);
    const chosen = model === 'default' ? 'detailed' : model;
    expect(calls).toEqual(['Инструкция detailed', chosen, chosen]);
  }
});

it('does not fall back to a built-in role through a damaged upper directory after rejection', () => {
  const file = join(home, 'agents/analyst.md');
  writeFileSync(file, '---\nname: analyst\n---\nValidate.');
  review('analyst', undefined, 'revoke');
  const graph = summaryGraph('daily', 'billing-api', 'billing');
  expect(() => binding.configuration(graph)).toThrow('Unconfirmed');
  renameSync(join(home, 'agents'), join(home, 'hidden'));
  symlinkSync(join(home, 'hidden'), join(home, 'agents'));
  expect(() => binding.configuration(graph)).toThrow('Unconfirmed');
  rmSync(join(home, 'agents'));
  mkdirSync(join(home, 'agents'));
  for (let i = 0; i <= 128; i++) writeFileSync(join(home, 'agents/example' + i + '.md'), 'Example');
  expect(() => binding.configuration(graph)).toThrow('Unconfirmed');
});
