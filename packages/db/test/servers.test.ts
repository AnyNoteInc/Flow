import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '../src/index.js';

const owner = 'a'.repeat(64), other = 'b'.repeat(64), first = '1'.repeat(64), second = '2'.repeat(64), slot = 'c'.repeat(64);
const path = 'mcp/docs.toml';
let home: string, db: Storage;
const open = () => openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../migrations') });
beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'flow-servers-')));
  for (const name of ['state', 'backups']) mkdirSync(join(home, name), { recursive: true });
  db = await open();
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });
const ref = () => { const { digest, revision } = db.servers(owner).read(path)!; return { path, digest, revision }; };
const tool = { name: 'search', wire: 'search', about: 'Search', access: 'read' as const, schema: { type: 'object' as const } };

it('opens a server only for the declaration the person agreed to', async () => {
  const store = db.servers(owner);
  store.observe([{ path, digest: first }]);
  expect(store.read(path)).toMatchObject({ revision: 1, confirmed: false, changed: false, off: false });
  store.confirm(ref());
  store.remember(path, first, () => ({ tools: [tool], keys: { [slot]: true } }));
  // Facts do not make a new version, and another account has a list of its own.
  expect(store.read(path)).toMatchObject({ revision: 2, confirmed: true, memory: { tools: [tool] } });
  expect(db.servers(other).read(path)).toBeUndefined();
  const stale = ref();
  store.observe([{ path, digest: second }]);
  expect(store.read(path)).toMatchObject({ revision: 3, confirmed: false, changed: true, memory: { tools: [], keys: { [slot]: true } } });
  expect(() => store.confirm(stale)).toThrow('Outdated server');
  store.remember(path, first, () => ({ tools: [tool] }));
  expect(store.read(path)!.memory.tools).toEqual([]);
  // The very same declaration needs no second word, also after a restart or while its file was away.
  store.observe([]);
  store.observe([{ path, digest: first }]);
  db.close();
  db = await open();
  expect(db.servers(owner).read(path)).toMatchObject({ confirmed: true, changed: false, off: false });
});

it('keeps the agreement while a server is off and forgets it with the server', () => {
  const store = db.servers(owner);
  store.observe([{ path, digest: first }]);
  store.confirm(ref());
  store.disable(ref());
  expect(store.read(path)).toMatchObject({ confirmed: true, off: true });
  store.carry(ref(), second);
  expect(store.read(path)).toMatchObject({ digest: second, confirmed: true, off: true });
  store.forget(path);
  expect(store.read(path)).toBeUndefined();
  store.observe([{ path, digest: second }]);
  expect(store.read(path)).toMatchObject({ confirmed: false, changed: false, off: false });
  store.carry(ref(), first);
  expect(store.read(path)).toMatchObject({ digest: first, confirmed: false });
});

const right = (wire = 'search', where = path) => ({ path: where, role: 'chat' as const, wire, name: 'ext_docs__' + wire.toLowerCase() });
const give = (policy: 'allow' | 'ask' | 'deny', target = right()) => { db.toolActions.set(owner, db.access.epoch(), target, policy); };
const policy = (target = right()) => db.toolActions.policy(owner, target);

it('takes «Разрешить» back with the server and with every change of it, and keeps what limits', () => {
  const store = db.servers(owner);
  const set = () => { give('allow'); give('ask', right('getIssue')); give('deny', right('drop')); give('allow', right('search', 'mcp/other.toml')); };
  const all = () => [policy(), policy(right('getIssue')), policy(right('drop')), policy(right('search', 'mcp/other.toml'))];
  store.observe([{ path, digest: first }, { path: 'mcp/other.toml', digest: first }]);
  set();
  store.observe([{ path, digest: first }]);
  expect(all()).toEqual(['allow', 'ask', 'deny', 'allow']);
  store.observe([{ path, digest: second }]);
  expect(all()).toEqual([undefined, 'ask', 'deny', 'allow']);
  store.observe([{ path, digest: first }]);
  expect(policy()).toBeUndefined();
  set();
  store.forget(path);
  expect(all()).toEqual([undefined, 'ask', 'deny', 'allow']);
});

it('keeps a right for the tool itself: another server under the same name gets none of it', () => {
  give('allow');
  expect(policy({ ...right(), path: 'mcp/a.toml' })).toBeUndefined();
  give('deny', right('getIssue'));
  // The name the model sees may change; the tool is the same.
  expect(policy({ ...right('getIssue'), name: 'ext_docs-1a2b3c__issue' })).toBe('deny');
  // A limit of an earlier version was kept by the visible name.
  db.toolActions.set(owner, db.access.epoch(), { role: 'chat', name: 'ext_docs__old' }, 'deny');
  expect(policy(right('old'))).toBe('deny');
});

it('gives a short name once and for good', async () => {
  const names = () => db.servers(owner);
  names().observe([{ path, digest: first }]);
  const pick = (name: string) => (taken: ReadonlySet<string>) => taken.has(name) ? name + '-2' : name;
  expect(names().alias(path, { layer: '', title: 'docs' }, pick('docs'))).toBe('docs');
  names().observe([{ path: 'mcp/a.toml', digest: first }]);
  expect(names().alias('mcp/a.toml', { layer: '', title: 'docs' }, pick('docs'))).toBe('docs-2');
  names().observe([{ path: 'repo/shop/mcp/docs.toml', digest: first }]);
  expect(names().alias('repo/shop/mcp/docs.toml', { layer: 'repo/shop', title: 'docs' }, pick('docs'))).toBe('docs');
  names().observe([{ path, digest: second }]);
  db.close();
  db = await open();
  // A change of the declaration, of its title or a restart moves nothing.
  expect(names().alias(path, { layer: '', title: 'wiki' }, pick('wiki'))).toBe('docs');
  names().forget(path);
  names().observe([{ path: 'mcp/b.toml', digest: first }]);
  const pickThird = vi.fn((taken: ReadonlySet<string>) => 'docs-' + (taken.size + 1));
  expect(names().alias('mcp/b.toml', { layer: '', title: 'docs' }, pickThird)).toBe('docs-3');
  expect([...pickThird.mock.calls[0]![0]].sort()).toEqual(['docs', 'docs-2']);
  // The place of a removed server: the same title has its name back, another one gets a name nobody had.
  names().observe([{ path, digest: first }]);
  expect(names().alias(path, { layer: '', title: 'wiki' }, pick('new'))).toBe('docs');
  names().forget(path);
  names().observe([{ path, digest: first }]);
  expect(names().alias(path, { layer: '', title: 'mail' }, taken => taken.has('docs') ? 'mail' : 'docs')).toBe('mail');
});
