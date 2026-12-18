import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createRedactor } from '@flow/logging';
import { openStorage, type Storage } from '@flow/db';
import { defaultPresets, requests, settingsGroup, summaryGraph, type GraphAgentTask } from '@flow/shared';
import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import { preferences, systemPreferences } from './preferences';
import { localSummary } from './summary';

let root: string;
let db: Storage;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'flow-prefs-'));
  for (const dir of ['state', 'backups', 'agents']) mkdirSync(join(root, dir));
  db = await openStorage(root, { mode: 'replay', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
});
afterEach(() => { db.close(); rmSync(root, { force: true, recursive: true }); });

const versions = { codex: 'a', n8n: 'b', node: 'c' };
it('applies simulated system choices without invoking any OS service or leaking configuration', () => {
  const send = vi.fn();
  const adapter = systemPreferences(true, send);
  adapter.apply({ notifications: false, launchAtLogin: true, tray: true });
  expect(adapter.preview('startup')).toBe('start');
  expect(adapter.preview('close')).toBe('tray');
  expect(adapter.preview('notification')).toBe('none');
  adapter.notify('watch');
  expect(send).not.toHaveBeenCalled();
  adapter.apply({ notifications: true, launchAtLogin: false, tray: false });
  expect(adapter.preview('startup')).toBe('none');
  expect(adapter.preview('close')).toBe('quit');
  adapter.notify('inbox');
  expect(send).toHaveBeenCalledExactlyOnceWith('inbox');
  expect(() => systemPreferences(false, send).preview('close')).toThrow();
});

it('exports only a validated group and prevents directory substitutions, unknown input and protected values', async () => {
  const redactor = createRedactor();
  const open = vi.fn(async () => '');
  const handlers = preferences(root, db, systemPreferences(true, vi.fn()), versions, redactor, open);
  await handlers['config.openArea']!('agents');
  expect(open).toHaveBeenCalledExactlyOnceWith(join(root, 'agents'));
  expect(requests['config.openArea'].args.safeParse(['../state']).success).toBe(false);
  expect(requests['settings.exportGroup'].args.safeParse(['general', 'test.toml']).success).toBe(false);
  const path = await handlers['settings.exportGroup']!('general');
  const content = readFileSync(join(root, path), 'utf8');
  expect(content).toContain('[general]');
  expect(content).not.toMatch(/settings\\.changed|slots|memoryEnabled/);
  redactor.protect('language');
  expect(() => handlers['settings.exportGroup']!('general')).toThrow();
  rmSync(join(root, 'exports'), { recursive: true });
  symlinkSync(join(root, 'state'), join(root, 'exports'), 'junction');
  expect(() => handlers['settings.exportGroup']!('codex')).toThrow();
  await expect(handlers['config.openArea']!('exports')).rejects.toThrow();
  expect(open).toHaveBeenCalledTimes(1);
});

it('checks both shortcut assignments, refuses unsafe profiles and applies per-role settings to subsequent threads', async () => {
  for (const jump of ['I', 'Q', 'Ctrl+C', 'K+I']) {
    expect(requests['settings.set'].args.safeParse(['general', { shortcuts: { jump, inbox: 'I' } }]).success).toBe(false);
  }
  expect(new Set(settingsGroup.options).size).toBe(14);
  const presets = structuredClone(defaultPresets);
  presets.analyst = { model: 'detailed', effort: 'high', instruction: 'evidence' };
  const agent = vi.fn(async (task: GraphAgentTask) => ({ threadId: randomUUID(), report: 'Итог', model: task.model }));
  const before = localSummary(agent, undefined, db.getSettings('codex').presets);
  db.setSettings('codex', { presets });
  const after = localSummary(agent, undefined, db.getSettings('codex').presets);
  const { nodes } = summaryGraph('example', 'billing-api', 'billing');
  for (const plan of [before, after]) {
    for (const node of nodes) await plan.apply(node, new AbortController().signal);
  }
  expect(agent.mock.calls.map(([task]) => task.model)).toEqual(['default', 'detailed']);
  expect(agent.mock.calls[1]?.[0]).toMatchObject(presets.analyst);
  expect(() => db.setSettings('codex', { presets: { ...presets, analyst: { ...presets.analyst, model: 'unapproved' } } } as never)).toThrow();
});
