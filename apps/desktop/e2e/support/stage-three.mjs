import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { openStorage } from '@flow/db';
import { launch } from './launch.mjs';
import { until } from './workflow.mjs';

// Each upgrade starts with an independently closed synthetic database pair,
// never a snapshot of a developer or customer profile.
const prefixes = {
  2: { flow: '0008_controls', runtime: '0019_activity' },
  3: { flow: '0015_backup_receipts', runtime: '0024_memory_cleanup' },
};
const migrations = join(import.meta.dirname, '../../../../packages/db/migrations');
async function copyPrevious(home, stage) {
  const root = await realpath(tmpdir());
  assert.equal(dirname(await realpath(home)), root);
  const folder = await mkdtemp(join(root, 'flow-stage' + stage + '-'));
  try {
    const migrationsFolder = join(folder, 'migrations');
    await cp(migrations, migrationsFolder, { recursive: true });
    for (const [area, last] of Object.entries(prefixes[stage])) {
      const file = join(migrationsFolder, area, 'meta/_journal.json');
      const journal = JSON.parse(await readFile(file, 'utf8'));
      const index = journal.entries.findIndex(entry => entry.tag === last);
      assert.ok(index > 0, 'Stage ' + stage + ' migration prefix missing');
      journal.entries = journal.entries.slice(0, index + 1);
      await writeFile(file, JSON.stringify(journal));
    }
    await Promise.all(['state', 'backups'].map(dir => mkdir(join(folder, dir))));
    const old = await openStorage(folder, { migrationsFolder, mode: 'replay' });
    const thread = randomUUID();
    try {
      old.setSettings('general', { language: 'ru' });
      old.permissions.set('assistant', 'workflow_archive', 'deny');
    } finally { old.close(); }
    // The chat goes in by hand: today's store writes columns this stage did not have.
    const chats = new Database(join(folder, 'state/runtime.db'), { fileMustExist: true });
    try {
      const owner = 'd'.repeat(64), now = Date.now();
      chats.prepare(`INSERT INTO threads(id,owner,mode,source,route,created_at,updated_at) VALUES(?,?,'replay','chat','{"kind":"personal"}',?,?)`)
        .run(thread, owner, now, now);
      chats.prepare("INSERT INTO messages(id,thread_id,role,content,ts) VALUES(?,?,'user',?,?)")
        .run(randomUUID(), thread, JSON.stringify({ role: 'user', text: 'Учебный чат другого профиля' }), now);
    } finally { chats.close(); }
    if (stage === 2) {
      const runtime = new Database(join(folder, 'state/runtime.db'), { fileMustExist: true });
      try {
        runtime.exec("INSERT INTO memory_candidates VALUES('orphan','stage2','pending'); INSERT INTO memory_index VALUES('old','stage2')");
      } finally { runtime.close(); }
    }
    await verifyStorage(folder, stage);
    await mkdir(join(home, 'state'));
    await Promise.all(['flow.db', 'state/runtime.db'].map(path =>
      copyFile(join(folder, path), join(home, path), constants.COPYFILE_EXCL)));
    await verifyStorage(home, stage);
    return thread;
  } finally { await rm(folder, { recursive: true, force: true }); }
}

const manifests = new Map();
async function readManifest(area) {
  const journal = JSON.parse(await readFile(join(migrations, area, 'meta/_journal.json'), 'utf8'));
  return Promise.all(journal.entries.map(async ({ tag, when }) => {
    const sql = await readFile(join(migrations, area, tag + '.sql'));
    return { tag, hash: createHash('sha256').update(sql).digest('hex'), created_at: when };
  }));
}
async function verifyFile(file, area, stage, check) {
  if (!manifests.has(area)) manifests.set(area, readManifest(area));
  const entries = await manifests.get(area);
  const expected = stage ? entries.findIndex(row => row.tag === prefixes[stage][area]) + 1 : entries.length;
  assert.ok(expected > 0);
  const db = new Database(file, { fileMustExist: true, readonly: true });
  try {
    assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.deepEqual(db.prepare('SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at').all(),
      entries.slice(0, expected).map(({ hash, created_at }) => ({ hash, created_at })));
    check?.(db);
  } finally { db.close(); }
}

export async function verifyStorage(home, stage) {
  await Promise.all([
    verifyFile(join(home, 'flow.db'), 'flow', stage),
    verifyFile(join(home, 'state/runtime.db'), 'runtime', stage),
  ]);
}

async function verifyMigration(home, stage, thread) {
  const backups = (await readdir(join(home, 'backups'))).filter(name => name.startsWith('before-migration-') && name.endsWith('.db'));
  assert.equal(backups.length, 1);
  const settings = db => {
    assert.equal(db.prepare("SELECT policy FROM permissions WHERE scope='assistant' AND target='workflow_archive'").pluck().get(), 'deny');
    assert.equal(db.prepare("SELECT json_extract(value,'$.language') FROM settings WHERE name='general'").pluck().get(), 'ru');
  };
  await Promise.all([
    verifyFile(join(home, 'backups', backups[0]), 'flow', stage, db => {
      settings(db);
      assert.ok(!db.pragma('table_info(connectors)').some(column => column.name === 'comm_owner'));
    }),
    verifyFile(join(home, 'flow.db'), 'flow', undefined, settings),
    verifyFile(join(home, 'state/runtime.db'), 'runtime', undefined, db => {
      const count = (table, condition, ...args) => db.prepare('SELECT count(*) FROM ' + table + ' WHERE ' + condition).pluck().get(...args);
      assert.equal(count('messages', 'thread_id=?', thread), 1);
      assert.equal(count('audit_log', "action='mcp.policy' AND target='workflow_archive'"), 1);
      if (stage === 2) {
        assert.equal(count('unassigned_memory_candidates', "id='orphan'"), 1);
        assert.equal(count('memory_candidates', "id='orphan'"), 0);
      }
    }),
  ]);
}

// The critical scenarios always run with every selected profile, also inside the replay
// QA archive. Reopening a given home must never reseed or repair its contents.
export function testProfiles(name, options, exercise, stages = [0, 2]) {
  for (const upgrade of stages) test(name + (upgrade ? ' [stage ' + upgrade + ' upgrade]' : ' [fresh]'), options, async () => {
    const opened = new Set();
    let remote = 0;
    async function start(home, flags) {
      const first = !opened.has(home);
      opened.add(home);
      const thread = first && upgrade ? await copyPrevious(home, upgrade) : undefined;
      if (first && !upgrade) assert.ok(!(await readdir(home)).includes('flow.db'));
      const desktop = await launch(home, flags);
      try {
        const track = request => {
          const url = new URL(request.url());
          if (['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) && url.hostname !== '127.0.0.1') remote++;
        };
        desktop.context().on('request', track);
        const sockets = page => page.on('websocket', track);
        desktop.windows().forEach(sockets);
        desktop.on('window', sockets);
        if (first && !upgrade && stages.includes(3)) {
          await (await desktop.firstWindow()).locator('h1').first().waitFor({ timeout: 20_000 });
          await verifyStorage(home);
        }
        if (thread) {
          const page = await desktop.firstWindow();
          await page.locator('h1').first().waitFor({ timeout: 20_000 });
          await verifyMigration(home, upgrade, thread);
          const identity = await until(page, async () => {
            const { threadId, generation, route } = await window.flow.chat.state('main');
            return route && { threadId, generation };
          });
          const history = await page.evaluate(identity => window.flow.chat.history(identity), identity);
          assert.ok(!history.some(entry => entry.id === thread));
          await assert.rejects(page.evaluate(input => window.flow.chat.archive(input), { ...identity, id: thread }));
        }
        return desktop;
      } catch (error) { await desktop.close(); throw error; }
    }
    await exercise(start);
    assert.ok(opened.size > 0);
    assert.equal(remote, 0, 'Unexpected non-local renderer request');
  });
}
