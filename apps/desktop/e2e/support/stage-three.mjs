import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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
async function copyStageTwo(home) {
  const root = await realpath(tmpdir());
  assert.equal(dirname(await realpath(home)), root);
  const folder = await mkdtemp(join(root, 'flow-stage2-'));
  try {
    const migrationsFolder = join(folder, 'migrations');
    await cp(join(import.meta.dirname, '../../../../packages/db/migrations'), migrationsFolder, { recursive: true });
    for (const [area, last] of [['flow', '0008_controls'], ['runtime', '0019_activity']]) {
      const file = join(migrationsFolder, area, 'meta/_journal.json');
      const journal = JSON.parse(await readFile(file, 'utf8'));
      const index = journal.entries.findIndex(entry => entry.tag === last);
      assert.ok(index > 0, 'Stage 2 migration prefix missing');
      journal.entries = journal.entries.slice(0, index + 1);
      await writeFile(file, JSON.stringify(journal));
    }
    await Promise.all(['state', 'backups'].map(dir => mkdir(join(folder, dir))));
    const old = await openStorage(folder, { migrationsFolder, mode: 'replay' });
    const thread = randomUUID();
    try {
      old.setSettings('general', { language: 'ru' });
      old.permissions.set('assistant', 'workflow_archive', 'deny');
      old.chats.store('d'.repeat(64), thread, { kind: 'personal' }, [{ role: 'user', text: 'Учебный чат другого профиля' }]);
    } finally { old.close(); }
    const runtime = new Database(join(folder, 'state/runtime.db'), { fileMustExist: true });
    try {
      runtime.exec("INSERT INTO memory_candidates VALUES('orphan','stage2','pending'); INSERT INTO memory_index VALUES('old','stage2')");
    } finally { runtime.close(); }
    await mkdir(join(home, 'state'));
    await Promise.all(['flow.db', 'state/runtime.db'].map(path =>
      copyFile(join(folder, path), join(home, path), constants.COPYFILE_EXCL)));
    return thread;
  } finally { await rm(folder, { recursive: true, force: true }); }
}

async function verifyMigration(home, thread) {
  assert.ok((await readdir(join(home, 'backups'))).some(name => name.startsWith('before-migration-')));
  for (const name of ['flow.db', 'state/runtime.db']) {
    const db = new Database(join(home, name), { fileMustExist: true, readonly: true });
    try {
      assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
      const count = (table, condition, ...args) => db.prepare('SELECT count(*) FROM ' + table + ' WHERE ' + condition).pluck().get(...args);
      if (name === 'flow.db') {
        assert.equal(count('permissions', "scope='assistant' AND target='workflow_archive' AND policy='deny'"), 1);
        assert.equal(count('settings', "name='general' AND json_extract(value,'$.language')='ru'"), 1);
      } else {
        assert.equal(count('messages', 'thread_id=?', thread), 1);
        assert.equal(count('audit_log', "action='mcp.policy' AND target='workflow_archive'"), 1);
        assert.equal(count('unassigned_memory_candidates', "id='orphan'"), 1);
        assert.equal(count('memory_candidates', "id='orphan'"), 0);
      }
    } finally { db.close(); }
  }
}

// The critical scenarios always run in both modes, also inside the replay
// QA archive. Reopening a given home must never reseed or repair its contents.
export function testProfiles(name, options, exercise) {
  for (const upgrade of [false, true]) test(name + (upgrade ? ' [stage 2 upgrade]' : ' [fresh]'), options, async () => {
    const opened = new Set();
    let remote = 0;
    async function start(home, flags) {
      const first = !opened.has(home);
      opened.add(home);
      const thread = first && upgrade ? await copyStageTwo(home) : undefined;
      if (first && !upgrade) assert.ok(!(await readdir(home)).includes('flow.db'));
      const desktop = await launch(home, flags);
      try {
        desktop.context().on('request', request => {
          const url = new URL(request.url());
          if (['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) && url.hostname !== '127.0.0.1') remote++;
        });
        if (thread) {
          const page = await desktop.firstWindow();
          await page.locator('h1').first().waitFor({ timeout: 20_000 });
          await verifyMigration(home, thread);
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
