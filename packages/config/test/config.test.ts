import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { requests, summaryGraph } from '@flow/shared';
import { createConfigService, readIssueWorkflow, watchMemory } from '../src/index.js';

let home: string;
let service: ReturnType<typeof createConfigService>;
const changed = vi.fn();
const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 5000 });

function write(path: string, value: string) {
  const file = join(home, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, value);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'flow-config-'));
  changed.mockClear();
});
afterEach(async () => {
  await service?.close();
  rmSync(home, { recursive: true, force: true });
});

it('creates an isolated home and preserves edits on a second startup', async () => {
  service = createConfigService(home, changed);
  for (const path of ['state/electron', 'state/codex', 'logs/sessions', 'workspace/worktrees', 'memory/repos', 'memory/topics']) {
    expect(existsSync(join(home, path))).toBe(true);
  }
  expect(readFileSync(join(home, '.gitignore'), 'utf8')).toContain('flow.db*');
  expect(service.report()).toEqual({ loaded: ['AGENTS.md'], pending: [], errors: [] });
  await service.close();
  write('AGENTS.md', 'Командные инструкции');
  write('.gitignore', 'local');
  service = createConfigService(home, changed);
  expect(service.get('AGENTS.md')).toBe('Командные инструкции');
  expect(readFileSync(join(home, '.gitignore'), 'utf8')).toBe('local');
});

it('reports a note written by hand, whatever program saved it', async () => {
  service = createConfigService(home, vi.fn());
  const watcher = watchMemory(home, changed);
  try {
    // The watcher needs a moment to begin; writing again until it answers keeps the test independent of that time.
    await vi.waitFor(() => { if (!changed.mock.calls.length) write('memory/topics/otpusk.md', '- Билеты куплены ' + Date.now() + '.\n'); expect(changed).toHaveBeenCalled(); }, { timeout: 8000, interval: 700 });
    await new Promise(resolve => setTimeout(resolve, 500));
    changed.mockClear();
    write('memory/topics/.otpusk.md.swp', 'x');
    write('memory/topics/notes.txt', 'x');
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(changed).not.toHaveBeenCalled();
    unlinkSync(join(home, 'memory/topics/otpusk.md'));
    await waitFor(() => expect(changed).toHaveBeenCalledOnce());
  } finally { await watcher.close(); }
}, 15_000);

it('extends only the original ignore template on upgrade and never follows a link', async () => {
  const old = 'flow.db*\nbackups/\nlogs/\nstate/\nworkspace/\n';
  const path = join(home, '.gitignore');
  write('.gitignore', old);
  service = createConfigService(home, changed);
  expect(readFileSync(path, 'utf8')).toBe(old + 'workspace-alt/\nexports/\n');
  await service.close();
  unlinkSync(path);
  write('custom', old);
  linkSync(join(home, 'custom'), path);
  service = createConfigService(home, changed);
  expect(readFileSync(path, 'utf8')).toBe(old);
});

it('loads declarative files and keeps servers, script skills and team bundles inactive', () => {
  write('agents/qa.md', '---\nname: qa\nsandbox: read-only\n---\nПроверяй код.');
  write('skills/help/SKILL.md', '---\nname: help\ndescription: Help\n---\nExplain');
  write('skills/exec/SKILL.md', '---\nname: exec\ndescription: Run\n---\nRun');
  write('skills/exec/scripts/tool.sh', 'exit 1');
  write('mcp/test.toml', '[mcp_servers.test]\ncommand="nothing"\nargs=["--help"]');
  write('mcp/jira.toml', '[mcp_servers.jira]\nurl="https://example.org"\n[mcp_servers.jira.flow]\ntoken="${secret:jira}"');
  write('workflows/example.json', JSON.stringify({ name: 'Example', nodes: [], connections: {} }));
  write('packages/team/agents/dev.md', 'Untrusted');
  service = createConfigService(home, changed);
  const report = requests['config.report'].result.parse(service.report());
  expect(report.errors).toEqual([]);
  expect(report.loaded).toEqual(['AGENTS.md', 'agents/qa.md', 'skills/help/SKILL.md', 'workflows/example.json']);
  expect(report.pending).toEqual(['mcp/jira.toml', 'mcp/test.toml', 'packages/team', 'skills/exec/SKILL.md']);
  for (const path of report.pending) expect(service.get(path)).toBeUndefined();
  expect(service.get('agents/qa.md')).toMatchObject({ header: { sandbox: 'read-only' } });
});

it('rejects executable headers and broken files without copying contents into errors', () => {
  write('agents/unsafe.md', '---js\n({name:"unsafe"})\n---\nTest');
  write('mcp/broken.toml', '[mcp_servers.test]\nurl = "private-value');
  write('mcp/plain.toml', '[mcp_servers.test]\ncommand = "x"\n[mcp_servers.test.flow]\ntoken = "private-value"');
  write('workflows/broken.json', '{"name":"private-value"}');
  service = createConfigService(home, changed);
  const report = service.report();
  expect(report.loaded).toEqual(['AGENTS.md']);
  expect(report.errors).toHaveLength(4);
  expect(report.errors.find(e => e.path === 'mcp/broken.toml')?.line).toBe(2);
  expect(JSON.stringify(report)).not.toContain('private-value');
});

it('accepts secret references and ordinary environment values but rejects plaintext tokens', () => {
  const server = '[mcp_servers.client]\ncommand = "client"\n';
  write('mcp/valid.toml', server + 'env = { LANG = "ru", API_TOKEN = "${secret:service}" }');
  write('mcp/invalid.toml', server + 'env = { API_TOKEN = "private-value" }');
  service = createConfigService(home, changed);
  const report = service.report();
  expect(report.pending).toEqual(['mcp/valid.toml']);
  expect(report.errors.map(issue => issue.path)).toEqual(['mcp/invalid.toml']);
  expect(JSON.stringify(report)).not.toContain('private-value');
});

it('identifies the YAML field that failed validation by line number', () => {
  write('agents/qa.md', '---\nname: qa\nsandbox: invalid\n---\nReview');
  service = createConfigService(home, changed);
  expect(service.report().errors[0]).toMatchObject({ path: 'agents/qa.md', line: 3 });
});

it('observes edits, keeps the last valid content, recovers and handles removal', async () => {
  const path = 'agents/reviewer.md';
  const header = '---\nname: reviewer\n---\n';
  write(path, header + 'First');
  service = createConfigService(home, changed);
  write(path, 'broken');
  await waitFor(() => expect(service.report().errors[0]?.path).toBe(path));
  expect(service.get(path)).toMatchObject({ content: 'First' });
  write(path, header + 'Second');
  await waitFor(() => expect(service.get(path)).toMatchObject({ content: 'Second' }));
  expect(service.report().errors).toEqual([]);
  unlinkSync(join(home, path));
  await waitFor(() => expect(service.get(path)).toBeUndefined());
  expect(changed).toHaveBeenCalled();
});

it('tells a saved process from a change of anything else', async () => {
  const draft = 'workflows/' + summaryGraph('sample', 'billing-api', 'billing').id + '.draft.json';
  const text = (name: string) => JSON.stringify({ ...summaryGraph('sample', 'billing-api', 'billing'), name });
  write(draft, text('Первая'));
  service = createConfigService(home, changed);
  await new Promise(resolve => setTimeout(resolve, 400));
  changed.mockClear();
  write(draft, text('Вторая'));
  await waitFor(() => expect(changed).toHaveBeenCalledExactlyOnceWith(true));
  changed.mockClear();
  write(draft, text('Третья'));
  write('agents/reviewer.md', '---\nname: reviewer\n---\nReview');
  await waitFor(() => expect(service.get('agents/reviewer.md')).toBeDefined());
  expect(changed).toHaveBeenLastCalledWith(false);
});

it.each(['scripts', 'Scripts', 'SCRIPTS'])('withdraws a skill immediately when %s appear', async folder => {
  const path = 'skills/support/SKILL.md';
  write(path, '---\nname: support\ndescription: Help\n---\nDescribe');
  service = createConfigService(home, changed);
  expect(service.get(path)).toBeDefined();
  write('skills/support/' + folder + '/task.sh', 'exit 1');
  await waitFor(() => expect(service.report().pending).toContain(path));
  expect(service.get(path)).toBeUndefined();
});

it('does not follow symbolic links in configuration folders', () => {
  write('external.md', '---\nname: external\n---\nTest');
  mkdirSync(join(home, 'agents'));
  symlinkSync(join(home, 'external.md'), join(home, 'agents/external.md'));
  service = createConfigService(home, changed);
  expect(service.report().errors[0]?.path).toBe('agents/external.md');
  expect(service.get('agents/external.md')).toBeUndefined();
});

it('rejects a symlink as FLOW_HOME before creating any files in its target', () => {
  const target = join(home, 'other');
  const alias = join(home, 'alias');
  mkdirSync(target);
  symlinkSync(target, alias, 'dir');
  expect(() => createConfigService(alias, changed)).toThrow(/FLOW_HOME/);
  expect(existsSync(join(target, 'state'))).toBe(false);
  expect(existsSync(join(target, 'AGENTS.md'))).toBe(false);
});


it('keeps unpublished changes intact and refuses linked workflow files', () => {
  service = createConfigService(home, changed);
  const file = join(home, 'workflows/sentry-fix.json');
  const copy = join(home, 'original.json');
  const original = readIssueWorkflow(home);
  expect(readIssueWorkflow(home)).toEqual(original);
  const edited = JSON.stringify({ ...original, name: 'Changed' });
  writeFileSync(file, edited);
  expect(() => readIssueWorkflow(home)).toThrow();
  expect(readFileSync(file, 'utf8')).toBe(edited);
  writeFileSync(copy, JSON.stringify(original));
  unlinkSync(file);
  symlinkSync(copy, file);
  expect(() => readIssueWorkflow(home)).toThrow('Invalid workflow file');
  unlinkSync(file);
  linkSync(copy, file);
  expect(() => readIssueWorkflow(home)).toThrow('Invalid workflow file');
});


it('upgrades a previously bundled workflow without overwriting a locally edited copy', () => {
  service = createConfigService(home, changed);
  const original = readFileSync(new URL('./fixtures/sentry-fix-v1.json', import.meta.url), 'utf8');
  const dir = join(home, 'workflows');
  const file = join(dir, 'sentry-fix.json');
  writeFileSync(file, original + ' ');
  expect(() => readIssueWorkflow(home)).toThrow('Unpublished changes');
  expect(readFileSync(file, 'utf8')).toBe(original + ' ');
  writeFileSync(file, original);
  const updated = readIssueWorkflow(home);
  expect(updated.nodes.some(node => node.id === 'permission')).toBe(true);
  expect(readIssueWorkflow(home)).toEqual(updated);
  const backups = readdirSync(dir).filter(name => name.endsWith('.bak'));
  expect(backups).toHaveLength(1);
  expect(readFileSync(join(dir, backups[0]!), 'utf8')).toBe(original);
});


it('refreshes eligibility when the same workflow JSON is restored with safe metadata', async () => {
  const file = join(home, 'workflows/sentry-fix.json');
  const body = readFileSync(new URL('../src/defaults/sentry-fix.json', import.meta.url), 'utf8');
  write('workflows/sentry-fix.json', body + ' '.repeat(70_000));
  service = createConfigService(home, changed);
  expect(service.report().errors.map(item => item.path)).toContain('workflows/sentry-fix.json');
  writeFileSync(file, body);
  await waitFor(() => expect(service.report().errors).toEqual([]));
  const extra = join(home, 'copy');
  linkSync(file, extra);
  writeFileSync(file, body + ' ');
  await waitFor(() => expect(service.report().errors.map(item => item.path)).toContain('workflows/sentry-fix.json'));
  unlinkSync(file);
  writeFileSync(file, body);
  await waitFor(() => expect(service.report().errors).toEqual([]));
});

it('observes changes to pending MCP parameters regardless of extension case and filters protected filenames', async () => {
  const protectedName = 'private-fixture';
  const path = 'mcp/doc.TOML';
  const source = '[mcp_servers.docs]\ncommand="flow-search"\n';
  write(path, source);
  write('mcp/' + protectedName + '.toml', source);
  write('mcp/' + protectedName + '-broken.toml', '[');
  service = createConfigService(home, changed, text => text.includes(protectedName));
  expect(service.report().pending).toEqual([path]);
  expect(JSON.stringify(service.report())).not.toContain(protectedName);
  write(path, source + 'enabled_tools=["search"]\n');
  await waitFor(() => expect(changed).toHaveBeenCalled());
  expect(service.report().pending).toEqual([path]);
});
