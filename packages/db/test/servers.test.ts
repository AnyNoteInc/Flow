import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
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
